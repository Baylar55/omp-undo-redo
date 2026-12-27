import type { AnyContext } from "../host-contract.js";
import { timedOutAfter, track } from "../infra/async.js";
import { logFailure, reportFailure } from "../infra/debug-log.js";
import { prepareBeforeTurn } from "../snapshot/capture.js";
import { releasePendingCheckpoint } from "../snapshot/checkpoint-refs.js";
import { runCaptureGc } from "../store/maintenance/gc.js";
import type { PendingTurnCheckpoint } from "../types.js";
import { liveSessionId, notifySessionOnly, stateOf, turnBackend } from "./controller.js";
import { gcKey, isMainSession } from "./housekeeping.js";
import type { ExtensionServices, SessionState } from "./services.js";
import { Turn } from "./turn.js";

export async function releasePending(
  services: ExtensionServices,
  pendingCheckpoint: PendingTurnCheckpoint,
  keepIndex = false,
): Promise<void> {
  if (pendingCheckpoint.kind === "git") {
    await releasePendingCheckpoint(
      services.gitRunnerFor(pendingCheckpoint.repository),
      pendingCheckpoint,
      services.leasePool,
      keepIndex,
    );
  }
}

/** Detaches the session's latest turn, abandoning it unless `agent_end`
 *  claimed it. Returns the checkpoint the caller must release. */
export function dropTurn(state: SessionState): PendingTurnCheckpoint | undefined {
  const checkpoint = state.turn?.abandon();
  state.turn = undefined;
  return checkpoint;
}

/** Settles once no undo or redo is running, in any session: they share the
 *  workspace. Never rejects. */
export async function restoresSettled(services: ExtensionServices): Promise<void> {
  await Promise.all([...services.sessions.values()].map((s) => s.navigation?.restored()));
}

function beginCapture(
  services: ExtensionServices,
  state: SessionState,
  turn: Turn,
  task: () => Promise<PendingTurnCheckpoint>,
): void {
  const { promise: captured, resolve } = Promise.withResolvers<void>();
  turn.startCapture(captured);
  state.capture = turn;
  void track(async () => {
    try {
      const checkpoint = await task().catch((error: unknown): PendingTurnCheckpoint => {
        logFailure("capture-failed", error);
        return turn.boundaryOnly();
      });
      // Refused by a turn no `agent_end` ever claimed (two
      // `before_agent_start` events without one in between): this is then the
      // only place left that can release it.
      if (services.flags.closing || state.capture !== turn || !turn.settle(checkpoint)) {
        // A newer turn of the session snapshots over its index.
        await releasePending(services, checkpoint, state.turn !== undefined);
      } else if (checkpoint.kind === "git") {
        const { repository } = checkpoint;
        const capturesInFlight = [...services.sessions.values()].filter(
          (s) => s.capture !== undefined,
        ).length;
        if (services.gcQueue.countCapture(gcKey(repository), capturesInFlight > 1)) {
          void track(
            () => services.gcQueue.schedule(repository, runCaptureGc),
            services.housekeepingOperations,
          );
        }
      }
    } catch (error) {
      // Reported, never rethrown: nobody awaits this, and an unhandled
      // rejection ends the host process. The checkpoint is not released here:
      // the turn may already hold it.
      reportFailure("capture-settle-failed", error);
    } finally {
      resolve();
      if (state.capture === turn) state.capture = undefined;
    }
  }, services.activeOperations);
}

export async function beforeAgentStart(
  services: ExtensionServices,
  typed: AnyContext,
): Promise<void> {
  if (services.flags.closing) return;
  if (!isMainSession(services, typed)) return;
  const sessionId = liveSessionId(services, typed);
  const state = stateOf(services, sessionId);
  // A message steered into the running loop: its edits belong to the turn
  // already open, whose checkpoint must stay held until agent_end. This
  // session's turn: OMP ends a run a switch interrupts with no `agent_end`.
  if (services.flags.run === "open" && state.turn?.open) return;
  services.flags.toolBeforeTurn = false;
  const turnStartLeaf = typed.sessionManager.getLeafId();
  const abandoned = dropTurn(state);
  // Before any await: the host stops waiting for this handler after 30 s and
  // runs the turn, whose tool calls and `agent_end` must find it.
  const turn = new Turn(turnStartLeaf);
  state.turn = turn;
  services.turnSequence += 1;
  // Started again with no run in between (an `agent_end` would have claimed
  // it): OMP repeats this event for one prompt when its base system prompt
  // changed meanwhile, and an aborted prompt can be sent again. The user may
  // have edited files since the earlier snapshot read them, and undo would
  // revert those edits as the turn's: a fresh one follows it.
  const inFlight = state.capture;
  const replaced =
    inFlight?.phase === "closed" && inFlight.startLeaf === turnStartLeaf
      ? inFlight.captured
      : undefined;
  // Bound concurrent captures: any other turn that starts while an earlier
  // turn's capture is still in flight gets no capture of its own instead of
  // stacking overlapping `git add` runs over the same workspace.
  if (inFlight && !replaced) turn.settle(turn.boundaryOnly());
  // Its index is kept, so the snapshot below does not re-hash the workspace.
  if (abandoned) await releasePending(services, abandoned, true);
  if (turn.phase !== "opening") return;

  const backend = await turnBackend(services, typed, sessionId, turnStartLeaf);
  // Ended or dropped meanwhile (shutdown, a session start or switch): too late
  // to capture.
  if (turn.phase !== "opening") return;
  if (!backend) {
    turn.settle(turn.boundaryOnly());
    return;
  }
  state.backend = backend;
  if (backend.kind === "session") {
    notifySessionOnly(services, typed, sessionId, backend.reason);
  }
  beginCapture(services, state, turn, async () => {
    await replaced;
    // Started again once more meanwhile: only the last one needs a snapshot.
    if (turn.phase === "closed") return turn.boundaryOnly();
    // Half-restored files are no baseline. Waited for here as well as in the
    // registry: that wait is bounded, and a run with no prompt never had it.
    // shortcut: a turn that waits only here keeps the leaf it started from. If
    // the undo then moves the conversation, undoing the turn lands on the
    // undone branch (its files are right); take the undo's landing leaf if
    // users hit that.
    await restoresSettled(services);
    if (services.flags.closing) return turn.boundaryOnly();
    const prepared =
      backend.kind === "git"
        ? await prepareBeforeTurn(
            backend.git,
            backend.repository,
            sessionId,
            services.leasePool,
            services.ownerRegistry,
          )
        : { status: "session_only" as const, reason: backend.reason };
    // The leaf recorded above, never a fresh getLeafId(): the run has moved it.
    const checkpoint: PendingTurnCheckpoint =
      prepared.status === "git"
        ? { ...prepared.checkpoint, parentLeafId: turnStartLeaf }
        : { kind: "session", reason: prepared.reason, parentLeafId: turnStartLeaf };
    // A tool ran before this snapshot finished, so it may contain the
    // turn's own edits: undo would "restore" them and report success.
    // Only the ref is wrong; the index is a valid stat cache of a real
    // worktree read. Deleting it, or skipping the snapshot of a turn already
    // `late`, would make the next turn re-hash from scratch, overrun again,
    // and never get a checkpoint.
    if (checkpoint.kind === "git" && turn.late) {
      await releasePending(services, checkpoint, true).catch(() => undefined);
      return turn.boundaryOnly();
    }
    return checkpoint;
  });
  await timedOutAfter(turn.captured, services.captureDeadlineMs);
}

/** A run with no prompt of its own (`/retry`, a wake) gets its own turn, or its
 *  edits would belong to none. A run that continues an open turn joins it.
 *  Never waits out a running undo: OMP delivers that undo's own
 *  `session_before_tree` only after this handler. Its tool calls wait instead. */
export function agentStart(services: ExtensionServices, typed: AnyContext): Promise<void> {
  const sessionId = liveSessionId(services, typed);
  if (services.sessions.get(sessionId)?.turn?.open) return Promise.resolve();
  // Read first: opening the turn clears it.
  const { toolBeforeTurn } = services.flags;
  const started = beforeAgentStart(services, typed);
  const turn = services.sessions.get(sessionId)?.turn;
  if (turn?.phase === "opening") {
    turn.opening = started.catch(() => undefined);
    turn.late = toolBeforeTurn;
  }
  return started;
}

/** `before_agent_start` stops waiting for the before-snapshot at the handler
 *  deadline, so tools can be called while git still reads the workspace. */
export async function toolCall(services: ExtensionServices, typed: AnyContext): Promise<void> {
  const state = services.sessions.get(liveSessionId(services, typed));
  const turn = state?.turn;
  // A subagent can share this runner; its tools are no sign of a run here.
  if (!turn?.open && typed.agent?.kind !== "sub") services.flags.toolBeforeTurn = true;
  if (!turn || turn.late || services.flags.closing) return;
  let { captured } = turn;
  if (turn.phase === "opening") {
    // The host already gave up on `before_agent_start`: do not hold its tools too.
    if (!turn.opening) {
      turn.late = true;
      return;
    }
    // It never waited for `agent_start`: a retried tool call can get here first.
    captured = turn.opening.then(() => turn.captured);
  } else if (state.capture !== turn) {
    // Only the turn's own snapshot: an earlier turn's never becomes its baseline.
    return;
  }
  if (await timedOutAfter(captured, services.toolCallDeadlineMs)) turn.late = true;
}
