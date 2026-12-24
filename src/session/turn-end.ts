import type { AnyContext } from "../host-contract.js";
import { timedOutAfter } from "../infra/async.js";
import { reportFailure } from "../infra/debug-log.js";
import { finishAfterTurn } from "../snapshot/capture.js";
import { releaseCheckpoint, retainCheckpointForResume } from "../snapshot/checkpoint-refs.js";
import type { SessionOnlyCheckpoint } from "../types.js";
import {
  createNavigation,
  ensureNavigation,
  liveSessionId,
  notifySessionOnly,
  recordSessionId,
  stateOf,
} from "./controller.js";
import type { SessionNavigation } from "./navigation.js";
import type { ExtensionServices, SessionState } from "./services.js";
import type { Turn } from "./turn.js";
import { releasePending } from "./turn-start.js";

/** Finalizes a turn `agentEnd` just claimed. Never `async`, see there. */
function beginFinalizeTurn(
  services: ExtensionServices,
  typed: AnyContext,
  state: SessionState,
  sessionId: string,
  turn: Turn,
  leafId: string | null,
): Promise<void> {
  // Read here, not inside the finalize: a deferred finalize runs after the
  // next turn already bumped the counter, and the comparison below is
  // exactly what detects that.
  const turnSequence = services.turnSequence;
  // An earlier turn whose capture overran its deadline may still be
  // finalizing. Its checkpoint must land in the history before this turn's,
  // or the recorded order would not match the turn order (and a session-only
  // boundary would convert file checkpoints that are not yet recorded).
  const previousFinalize = state.finalize;
  const ready = previousFinalize ? previousFinalize.then(() => turn.captured) : turn.captured;
  let handlerRelease!: () => void;
  const handlerDone = new Promise<void>((resolve) => {
    handlerRelease = resolve;
  });
  const work = (async () => {
    try {
      if (await timedOutAfter(ready, services.captureDeadlineMs)) {
        // The capture (or the previous turn's finalize) overran the handler
        // deadline; this finalize goes on in the background.
        handlerRelease();
        await ready;
      }
      await finalizeTurn(services, typed, state, sessionId, turn, leafId, turnSequence);
    } finally {
      handlerRelease();
    }
  })();
  // Undo/redo wait on this; it stays registered across a deferred
  // continuation so the commands cannot slip in before the turn is recorded.
  const tracked = work.then(
    () => undefined,
    // Best-effort diagnostics only: the tracked promise must stay
    // never-rejecting for awaiting undo/redo handlers.
    (error) => reportFailure("finalize failed", error),
  );
  state.finalize = tracked;
  // A slow after-snapshot must not hold the handler past the host cap. The
  // early return is the same state as the deferred path above: the work
  // stays in `finalize`, and overlapping turns are safe (index leases are
  // checked out per run; `turnSequence` flags the gap).
  void timedOutAfter(tracked, services.finalizeDeadlineMs).then(() => handlerRelease());
  void tracked.then(() => {
    if (state.finalize === tracked) state.finalize = undefined;
  });
  return handlerDone;
}

/** The navigation for `sessionId`, creating and publishing one when the
 *  session has none (a turn can finalize before any navigation was built).
 *  `typed.sessionManager` is live: a deferred finalize can outlive a `/new` or
 *  `/resume`, and then a navigation built from it would belong to the wrong
 *  session. Null means the session cannot be resolved safely. */
async function resolveNavigation(
  services: ExtensionServices,
  typed: AnyContext,
  sessionId: string,
  turnStartLeaf: string | null,
): Promise<SessionNavigation | null> {
  const state = stateOf(services, sessionId);
  const known = state.navigation ?? (await state.initialization);
  if (known) return known;
  if (typed.sessionManager.getSessionId() !== sessionId) return null;
  // For the folder the turn started in: the session may have moved since, and
  // the new folder's navigation must never hold a checkpoint of the old one.
  const turnCtx = { ...typed, cwd: state.backend?.cwd ?? typed.cwd };
  const nav =
    (await ensureNavigation(services, turnCtx, turnStartLeaf)) ??
    createNavigation(typed, sessionId, undefined, services.runtimeStore, services.gitRunnerFor);
  state.navigation = nav;
  return nav;
}

/** Records a turn without a file checkpoint and warns once per (session,
 *  reason): otherwise a store that broke mid-session goes unnoticed until
 *  /undo. Backend reasons were announced at turn start; the key dedupes them. */
async function recordSessionOnly(
  services: ExtensionServices,
  typed: AnyContext,
  sessionId: string,
  checkpoint: SessionOnlyCheckpoint,
): Promise<void> {
  const nav = await resolveNavigation(services, typed, sessionId, checkpoint.parentLeafId);
  if (!nav) return;
  await nav.recordTurnEnd(checkpoint);
  // A deferred finalize can outlive a session switch: never warn the new one.
  if (typed.sessionManager.getSessionId() === sessionId) {
    notifySessionOnly(services, typed, sessionId, checkpoint.reason);
  }
}

async function finalizeTurn(
  services: ExtensionServices,
  typed: AnyContext,
  state: SessionState,
  turnSessionId: string,
  turn: Turn,
  leafId: string | null,
  turnSequence: number,
): Promise<void> {
  // Where the turn records: the session may have moved to a new id since it
  // started (`liveSessionId`), and its record with it.
  const sessionId = () => recordSessionId(services, state, turnSessionId);
  await turn.captured;
  const before = turn.take();
  if (!before) return;
  if (services.flags.closing) {
    await releasePending(services, before);
    return;
  }

  let completed: SessionOnlyCheckpoint | undefined;
  if (before.kind === "session") {
    completed = {
      kind: "session",
      reason: before.reason,
      parentLeafId: before.parentLeafId,
      leafId: leafId,
    };
  } else {
    const result = await finishAfterTurn(
      services.gitRunnerFor(before.repository),
      before,
      before.parentLeafId,
      leafId,
      services.leasePool,
    );
    if (result.status === "git") {
      if (services.flags.closing) {
        await releaseCheckpoint(
          services.gitRunnerFor(result.checkpoint.repository),
          result.checkpoint,
        );
        return;
      }
      // A next turn — in this session or any other, since they share the
      // workspace — started before this after-snapshot finished, so the
      // snapshot also contains that turn's edits: restoring from it would
      // revert two turns of file changes while moving one session boundary.
      // Only this turn loses its file checkpoint — every earlier turn's
      // stays restorable, and `applyCheckpoint` patches rather than checks
      // out, so it reports a conflict instead of clobbering unrecorded
      // edits when an older restore crosses this gap.
      if (services.turnSequence !== turnSequence) {
        await releaseCheckpoint(
          services.gitRunnerFor(result.checkpoint.repository),
          result.checkpoint,
        );
        await recordSessionOnly(services, typed, sessionId(), {
          kind: "session",
          reason: "file_history_gap",
          parentLeafId: before.parentLeafId,
          leafId,
        });
        return;
      }
      const nav = await resolveNavigation(services, typed, sessionId(), before.parentLeafId);
      if (!nav) {
        await releaseCheckpoint(
          services.gitRunnerFor(result.checkpoint.repository),
          result.checkpoint,
        );
        return;
      }
      const retained = await retainCheckpointForResume(
        services.gitRunnerFor(result.checkpoint.repository),
        sessionId(),
        result.checkpoint,
      );
      await nav.recordTurnEnd(retained);
      return;
    }
    completed = {
      kind: "session",
      reason: result.reason,
      parentLeafId: before.parentLeafId,
      leafId: leafId,
    };
  }
  await recordSessionOnly(services, typed, sessionId(), completed);
}

/** Never `async` (`npm run lint` refuses it): ending the run, claiming the
 *  turn and registering its finalize are one step. A command or prompt let in
 *  by an `await` between them would find the run over and no finalize to wait
 *  on, and navigate past a turn not recorded yet. */
export function agentEnd(
  services: ExtensionServices,
  typed: AnyContext,
  willContinue = false,
): Promise<void> {
  // Held is not settled: the continuation's edits belong to this turn, and its
  // own agent_end (or settleContinuation, if it never starts) finalizes it.
  services.flags.run = willContinue ? "held" : "idle";
  services.runEnd.resolve();
  if (willContinue) return Promise.resolve();
  services.flags.turnOpen = false;
  const sessionId = liveSessionId(services, typed);
  // A lookup, not stateOf: a turn with no record (a subagent's) has nothing to
  // finalize and must not leave an empty record behind.
  const state = services.sessions.get(sessionId);
  if (!state?.turn) return Promise.resolve();
  const { turn } = state;
  // Read before the claim: a throw after it would leave the turn no finalize.
  const leafId = typed.sessionManager.getLeafId();
  if (!turn.claim()) return Promise.resolve();
  return beginFinalizeTurn(services, typed, state, sessionId, turn, leafId);
}

/** A scheduled continuation can be skipped (an aborted retry, an async wake
 *  that never comes). A prompt, command or navigation reaching a turn still
 *  held open for one ends that turn first, at the current leaf. */
export function settleContinuation(services: ExtensionServices, typed: AnyContext): Promise<void> {
  return services.flags.run === "held" ? agentEnd(services, typed) : Promise.resolve();
}
