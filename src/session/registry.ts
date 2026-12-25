import { setTimeout as sleep } from "node:timers/promises";
import { SHUTDOWN_BUDGET_MS, SHUTDOWN_TURN_DRAIN_MS } from "../host-contract.js";
import type { AnyContext, CommandHost } from "../host-contract.js";
import { historyDirectory } from "../history/layout.js";
import { releaseSessionHeartbeat, touchSessionHeartbeat } from "../history/liveness.js";
import { timedOutAfter, track } from "../infra/async.js";
import { checkpointNamespace } from "../infra/paths.js";
import type { ActionId, PendingTurnCheckpoint } from "../types.js";
import {
  ensureNavigation,
  initializeNavigation,
  liveSessionId,
  recordSessionId,
  stateOf,
} from "./controller.js";
import {
  isMainSession,
  resweepRetention,
  retentionResweepIntervalMs,
  runShutdownHousekeeping,
} from "./housekeeping.js";
import type { SessionNavigation } from "./navigation.js";
import type { ExtensionServices } from "./services.js";
import { agentEnd, settleContinuation } from "./turn-end.js";
import {
  agentStart,
  beforeAgentStart,
  dropTurn,
  releasePending,
  restoresSettled,
  toolCall,
} from "./turn-start.js";

/** Why `/undo` or `/redo` cannot run now, or the navigation to run it on. */
export type CommandNavigation =
  | { status: "ready"; navigation: SessionNavigation }
  | { status: "subagent" | "capturing" | "finalizing" | "closing" };

/** The one entry point `host/` uses into `session/`. */
export type SessionRegistry = {
  publishActionResult(
    navigation: SessionNavigation,
    ctx: AnyContext,
    id: ActionId,
    token: string,
    applied: boolean,
  ): Promise<void>;
  commandNavigation(typed: AnyContext & CommandHost): Promise<CommandNavigation>;
  sessionStart(typed: AnyContext): Promise<void>;
  sessionTree(
    typed: AnyContext,
    event: { oldLeafId: string | null; newLeafId: string | null },
  ): Promise<void>;
  rememberNavigationSource(event: unknown, ctx: AnyContext): void;
  /** `cutsOffRun`: the switch ended any run of the session left (`/new`,
   *  `/resume`); a fork or branch does not. */
  adoptSwitchedSession(typed: AnyContext, cutsOffRun: boolean): Promise<void>;
  beforeAgentStart(typed: AnyContext): Promise<void>;
  agentStart(typed: AnyContext): Promise<void>;
  toolCall(typed: AnyContext): Promise<void>;
  agentEnd(typed: AnyContext, willContinue?: boolean): Promise<void>;
  settleContinuation(typed: AnyContext): Promise<void>;
  /** `leftSession`: a committed `/new`, `/resume` or fork (Pi), which clears redo. */
  shutdown(typed: AnyContext, leftSession?: boolean): Promise<void>;
};

/** Every session of this extension copy: session lifecycle events, switching
 *  away from a session, the liveness heartbeat, and shutdown. */
export function createRegistry(services: ExtensionServices): SessionRegistry {
  const { sessions } = services;
  let shutdownPromise: Promise<void> | null = null;

  // Cross-process liveness beats: load/save touch .active markers, but a
  // session left open and idle would otherwise go stale past the heartbeat
  // TTL while its owner process is still running. A slow unref'd interval
  // re-asserts liveness for exactly the locally active sessions (the same
  // set the sweeps already treat as protected), so foreign sweepers never
  // see a live session as expired. Sessions left via a switch drop out of
  // that set (releaseLeftSession). Deliberately not `backend`: membership
  // there is a cache entry, not liveness.
  const HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
  const heartbeatTimer = setInterval(() => {
    // Index lease dirs too: the temp sweep deletes ones untouched for 24h.
    void services.leasePool.touchLeases();
    const tracked = new Set<string>([
      ...[...sessions].flatMap(([id, s]) => (s.navigation === undefined ? [] : [id])),
      ...[...sessions].flatMap(([id, s]) => (s.initialization === undefined ? [] : [id])),
      ...[...sessions].flatMap(([id, s]) => (s.turn?.phase === "ready" ? [id] : [])),
    ]);
    for (const sessionId of tracked) {
      const backend = sessions.get(sessionId)?.backend;
      if (!backend || backend.kind === "session") continue;
      const sessionHash = checkpointNamespace(sessionId);
      void touchSessionHeartbeat(historyDirectory(backend.repository), sessionHash);
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  // Snapshots of secrets (.env) must not outlive the retention promise in a
  // process that stays up for days: re-run the expiry sweep on a slow timer.
  const retentionTimer = setInterval(
    () => {
      if (services.flags.servesMainSession) void resweepRetention(services);
    },
    retentionResweepIntervalMs(services.retentionDays, HEARTBEAT_INTERVAL_MS),
  );
  retentionTimer.unref();

  const navigations = (): SessionNavigation[] =>
    [...sessions.values()].flatMap((s) => (s.navigation === undefined ? [] : [s.navigation]));

  async function publishActionResult(
    navigation: SessionNavigation,
    ctx: AnyContext,
    id: ActionId,
    token: string,
    applied: boolean,
  ): Promise<void> {
    // Detached by a session switch: its emptied state would re-create the
    // left session's state file (or overwrite a resumed one's).
    if (navigation.suspended) return;
    // The command's own session move can be what made the host change the id.
    const sessionId = liveSessionId(services, ctx);
    await services.runtimeStore.publishActionResult(
      sessionId,
      navigation.snapshot(),
      ctx.sessionManager.getLeafId(),
      { id, applied, token },
    );
  }

  /** `/undo` and `/redo`: the session's navigation once the last turn's
   *  capture and every session's finalize settled. */
  async function commandNavigation(typed: AnyContext & CommandHost): Promise<CommandNavigation> {
    if (!isMainSession(services, typed)) return { status: "subagent" };
    // Commands run even mid-stream: the turn's finalize only registers at
    // agent_end, so the guards below must be read after the idle wait.
    await typed.waitForIdle();
    // The host emits `agent_end` to extensions only after its post-run
    // maintenance (compaction, session_stop hooks) and behind other
    // extensions' handlers, so its loop can be idle while this run's turn is
    // still unclaimed. Navigating now would revert the turn before it, and
    // the late finalize would then record this turn over the undone branch.
    if (
      services.flags.run === "open" &&
      (await timedOutAfter(services.runEnd.promise, services.captureDeadlineMs))
    ) {
      return { status: "finalizing" };
    }
    // A different gap: the host delivers `agent_end` (detached) before it
    // stops counting the prompt in flight, and `isIdle()` stays false until
    // then, so `runNavigation`'s busy check could refuse a command typed
    // mid-stream. Before the continuation settle: a continuation the host
    // schedules meanwhile still gets to open (`agent_start`).
    const idleBy = Date.now() + services.captureDeadlineMs;
    while (!typed.isIdle() && !services.flags.closing && Date.now() < idleBy) await sleep(50);
    // Idle with a turn still held for a continuation: it was skipped, or
    // waits on async work. Record it before navigating past it. Bounded like
    // the guards below: its after-snapshot alone may take the 25 s finalize
    // deadline (every turn under Pi < 0.80.4), and it stays in `finalize`.
    if (await timedOutAfter(settleContinuation(services, typed), services.captureDeadlineMs)) {
      return { status: "finalizing" };
    }
    // Read after the waits: the turn they waited on can be what moved the
    // session to a new id.
    const state = sessions.get(liveSessionId(services, typed));
    // Every session's: a session left by /new or /resume may still be taking
    // its after-snapshot of the shared workspace, and a restore written under
    // it would land in that session's checkpoint. Finalizes never reject.
    const finalizes = [...sessions.values()].flatMap((s) =>
      s.finalize === undefined ? [] : [s.finalize],
    );
    const guards: [Promise<unknown> | undefined, "capturing" | "finalizing"][] = [
      [state?.capture?.captured, "capturing"],
      [finalizes.length > 0 ? Promise.all(finalizes) : undefined, "finalizing"],
    ];
    for (const [work, status] of guards) {
      if (work && (await timedOutAfter(work, services.captureDeadlineMs))) return { status };
    }
    const navigation = await ensureNavigation(services, typed);
    if (!navigation) return { status: "closing" };
    // The session moved and a turn began finalizing during the wait above: the
    // navigation is still the old folder's, and would restore files there.
    if (sessions.get(liveSessionId(services, typed))?.backend?.cwd !== typed.cwd) {
      return { status: "finalizing" };
    }
    return { status: "ready", navigation };
  }

  async function suspendDetached(
    detachedNavigations: readonly SessionNavigation[],
    detachedPending: readonly PendingTurnCheckpoint[],
  ): Promise<void> {
    await Promise.allSettled([
      ...detachedNavigations.map((navigation) => navigation.suspend()),
      ...detachedPending.map((pendingCheckpoint) => releasePending(services, pendingCheckpoint)),
    ]);
  }

  async function invalidateAllRedo(): Promise<void> {
    await Promise.allSettled(navigations().map((navigation) => navigation.invalidateRedo()));
  }

  async function drainState(): Promise<void> {
    const detachedNavigations = navigations();
    const detachedPending = [...sessions.values()].flatMap((s) => dropTurn(s) ?? []);
    for (const s of sessions.values()) s.navigation = undefined;
    await suspendDetached(detachedNavigations, detachedPending);
  }

  /** `/new`, `/resume`, fork and handoff leave `sessionId`. Keeping it in the
   *  local active set would beat its heartbeat and shield it from retention
   *  for the process's lifetime; a later resume reloads it from its persisted
   *  history, as after a restart. Its in-flight work settles first so the
   *  last turn still lands in that history. */
  async function releaseLeftSession(
    typed: AnyContext,
    sessionId: string,
    token: object,
  ): Promise<void> {
    try {
      await drainLeftSession(typed, sessionId);
    } finally {
      // Even on a throw: left behind, the id would never follow a move again.
      if (services.leavingSessions.get(sessionId) === token) {
        services.leavingSessions.delete(sessionId);
      }
    }
  }

  async function drainLeftSession(typed: AnyContext, sessionId: string): Promise<void> {
    const state = stateOf(services, sessionId);
    for (;;) {
      const busy = state.finalize ?? state.initialization ?? state.capture?.captured;
      if (!busy) break;
      await Promise.allSettled([busy]);
    }
    // Resumed (or reloaded) again meanwhile: it is live. If the host has moved
    // it since, the record is the new id's (`liveSessionId` files it there).
    if (services.flags.closing || liveSessionId(services, typed) === sessionId) return;
    if (recordSessionId(services, state, sessionId) !== sessionId) return;
    const navigation = state.navigation;
    const backend = state.backend;
    const left = dropTurn(state);
    state.navigation = undefined;
    state.backend = undefined;
    // Nothing in flight (the loop above) and nothing left: drop the record, as
    // a later resume rebuilds it. Only this exact record: a concurrent release
    // of the same id may already have replaced it with a resumed session's.
    if (sessions.get(sessionId) === state && Object.values(state).every((v) => v === undefined)) {
      sessions.delete(sessionId);
    }
    services.explicitActiveHashes.delete(checkpointNamespace(sessionId));
    await Promise.all([
      services.runtimeStore.releaseSession(sessionId),
      suspendDetached(navigation ? [navigation] : [], left ? [left] : []),
      // Its pooled index would otherwise sit in the temp dir until shutdown;
      // a resume reseeds one. Idle only: a checked-out lease (`left`'s, which
      // suspendDetached releases) may still be under a running git; shutdown's
      // `releaseAll` still finds any such lease.
      services.leasePool.releasePersistentSnapshotIndices([sessionId], { inUse: false }),
    ]);
    // Its marker named this live process, which would shield it from every
    // sweep until exit; it now ages by mtime. Not if resumed meanwhile.
    if (backend?.kind === "git" && typed.sessionManager.getSessionId() !== sessionId) {
      await releaseSessionHeartbeat(
        historyDirectory(backend.repository),
        checkpointNamespace(sessionId),
      );
    }
  }

  async function sessionStart(typed: AnyContext): Promise<void> {
    if (services.flags.closing) return;
    if (!isMainSession(services, typed)) return;
    const sessionId = liveSessionId(services, typed);
    const state = stateOf(services, sessionId);
    const abandoned = dropTurn(state);
    // An in-flight capture for this session no longer belongs to a live turn:
    // it self-releases on completion via the identity check in beginCapture.
    state.capture = undefined;
    if (abandoned) await releasePending(services, abandoned);
    if (services.flags.closing) return;
    await initializeNavigation(services, typed, true);
  }

  async function sessionTree(
    typed: AnyContext,
    event: { oldLeafId: string | null; newLeafId: string | null },
  ): Promise<void> {
    if (services.flags.closing) return;
    const navigation = sessions.get(liveSessionId(services, typed))?.navigation;
    if (!navigation) return;
    await navigation.handleSessionTreeNavigation(event.oldLeafId, event.newLeafId);
  }

  // Switch and branch share one slot; if it is empty (never set, or clobbered by
  // an interleaved navigation) the post-event invalidates every session's redo,
  // which is a safe superset, and releases no session (unknown source).
  const rememberNavigationSource = (_event: unknown, ctx: AnyContext): void => {
    if (services.flags.closing) return;
    services.flags.pendingNavigationSourceSessionId = liveSessionId(services, ctx);
  };

  // The host emits no `session_start` for the session it switched to, so its
  // navigation is built here, before any turn: built lazily by that turn's
  // finalize, it would rebuild a branch that already holds the turn.
  async function adoptSwitchedSession(typed: AnyContext, cutsOffRun: boolean): Promise<void> {
    if (services.flags.closing) return;
    if (!isMainSession(services, typed)) return;
    const sourceSessionId = services.flags.pendingNavigationSourceSessionId;
    const token = {};
    if (sourceSessionId) services.leavingSessions.set(sourceSessionId, token);
    // Files the copy's record before anything awaits: from then on
    // `liveSessionId` finds it and never refiles the source's (see there).
    const sessionId = liveSessionId(services, typed);
    stateOf(services, sessionId);
    // OMP sends no `agent_end` for a run it cut off, except on a same-id
    // reload: left `open`, `/undo` would wait for one and refuse.
    if (cutsOffRun && sourceSessionId !== sessionId) {
      services.flags.run = "idle";
      services.runEnd.resolve();
    }
    services.flags.pendingNavigationSourceSessionId = null;
    // Live again (a same-id reload, or a resume of a session still being left).
    services.leavingSessions.delete(sessionId);
    if (sourceSessionId) {
      try {
        await sessions.get(sourceSessionId)?.navigation?.invalidateRedo();
      } finally {
        // Detached: the switch must not wait out the source's deferred
        // finalize. Even if the invalidation failed: it ends `token` too.
        void track(
          () => releaseLeftSession(typed, sourceSessionId, token),
          services.activeOperations,
        );
      }
    } else {
      await invalidateAllRedo();
    }
    // Keeps a live navigation (same-id reload, or a resume racing the
    // release above); otherwise loads the stored history.
    await ensureNavigation(services, typed);
  }

  function shutdown(typed: AnyContext, leftSession = false): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    // The continuation a held turn waits for never starts now. Synchronous up
    // to its registered finalize, which the drain below waits on.
    void settleContinuation(services, typed);
    // Captured before the detach below. Pi replaces this copy on `/new`,
    // `/resume` and fork; like OMP's `adoptSwitchedSession`, the session left
    // loses its redo. Pi's copy serves one session, so this is that session's.
    // ponytail: a `/new` while the session's history is still loading finds
    // no navigation (it is published only after the load, and `closing` stops
    // that), so the stored redo survives; clearing it would mean awaiting
    // `initialization` here before the detach.
    const leftNavigations = leftSession ? navigations() : [];
    services.flags.closing = true;
    services.flags.pendingNavigationSourceSessionId = null;
    const unclaimed = [...sessions.values()].flatMap((s) => dropTurn(s) ?? []);
    shutdownPromise = (async () => {
      clearInterval(heartbeatTimer);
      clearInterval(retentionTimer);
      // Priority order: whatever OMP's cap cuts off runs on in the background
      // and is lost only if the process exits first.
      const teardown = (async () => {
        try {
          // First, and never cut short: `drainState` below suspends every
          // navigation outside its queue, and a suspended navigation never
          // saves. An invalidation landing after it would be dropped, keeping
          // the stored redo the user just left behind.
          await Promise.allSettled(
            leftNavigations.map((navigation) => navigation.invalidateRedo()),
          );
          // Then local cleanup: idle index leases (a checked-out one may sit
          // under a running git) and the runtime directory.
          await Promise.all([
            services.leasePool.releaseAll({ inUse: false }),
            services.runtimeStore.shutdown(),
          ]);
          // Turn work only, never gcs or sweeps. The navigations stay attached
          // meanwhile: a finalize done by then records its turn, so the next
          // process can undo its files.
          await timedOutAfter(
            Promise.allSettled([
              ...unclaimed.map((checkpoint) => releasePending(services, checkpoint)),
              ...services.activeOperations,
              ...[...sessions.values()].flatMap((s) =>
                s.finalize === undefined ? [] : [s.finalize],
              ),
            ]),
            SHUTDOWN_TURN_DRAIN_MS,
          );
          // A finalize still running releases its own checkpoint on completion,
          // as does a capture (closing is set); the boot sweep reclaims an
          // index one leaves behind.
          services.flags.finalizesCut = true;
          await services.leasePool.releaseAll();
          await drainState();
          await services.ownerRegistry.shutdown();
        } finally {
          // Even when a step above rejected: a failed subagent shutdown must
          // not pin its pool in `livePools` for the process's lifetime.
          services.leasePool.dispose();
        }
      })();
      // A git step that overran the budget must not cost the checked-out
      // leases: drop them now, filesystem only.
      if (await timedOutAfter(teardown, SHUTDOWN_BUDGET_MS)) {
        await services.leasePool.releaseAll();
      }
      void runShutdownHousekeeping(services, teardown);
    })();
    return shutdownPromise;
  }

  return {
    publishActionResult,
    commandNavigation,
    sessionStart,
    sessionTree,
    rememberNavigationSource,
    adoptSwitchedSession,
    // Before `agent_start`: a new prompt, not the scheduled continuation.
    beforeAgentStart: async (typed) => {
      // A source still set is from a cancelled or rolled-back switch (OMP
      // starts no turn mid-switch), and would stop `liveSessionId` following a
      // move. ponytail: a move after a cancel within the same turn still loses
      // that turn; no event marks the cancel any sooner.
      if (isMainSession(services, typed)) services.flags.pendingNavigationSourceSessionId = null;
      await settleContinuation(services, typed);
      // The whole command, not just its file writes: the turn starts at the
      // leaf a running undo or redo lands on.
      await timedOutAfter(restoresSettled(services), services.toolCallDeadlineMs);
      await beforeAgentStart(services, typed);
    },
    // Leaves `pendingNavigationSourceSessionId` set, unlike a prompt: OMP can
    // start a scheduled retry while a switch still awaits its pre-event, and
    // the switch would then lose the session it leaves.
    agentStart: (typed) => {
      if (services.flags.run !== "open") services.runEnd = Promise.withResolvers<void>();
      services.flags.run = "open";
      return agentStart(services, typed);
    },
    toolCall: (typed) => toolCall(services, typed),
    agentEnd: (typed, willContinue) => agentEnd(services, typed, willContinue),
    settleContinuation: (typed) => settleContinuation(services, typed),
    shutdown,
  };
}
