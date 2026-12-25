import {
  DEFAULT_CAPTURE_DEADLINE_MS,
  DEFAULT_FINALIZE_DEADLINE_MS,
  DEFAULT_TOOL_CALL_DEADLINE_MS,
} from "../host-contract.js";
import { readRetentionDays } from "../history/retention.js";
import { RuntimeActionStateStore } from "../runtime/action-state.js";
import { IndexLeasePool } from "../snapshot/index-leases.js";
import { defaultGitRunnerFactory } from "../store/backend.js";
import type { FileBackend, PrivateRepoEntry } from "../store/backend.js";
import { snapshotRunnerEnv } from "../store/git-store.js";
import { localHostIdentity, localRuntimeScope } from "../store/host-identity.js";
import { GcQueue } from "../store/maintenance/gc.js";
import { CheckpointOwnerRegistry } from "../store/owners.js";
import type { CwdGitRunnerFactory, GitRepository, GitRunner } from "../types.js";
import type { SessionNavigation } from "./navigation.js";
import type { Turn } from "./turn.js";

/** A session's backend and the folder (`ctx.cwd`) it was resolved for: `/move`,
 *  `/wt` and `!cd` change the folder but keep the session. */
export type SessionBackend = FileBackend & { cwd: string };

/** One session's turn and navigation state. The last three fields can name
 *  three different turns: one finalizing, the next one capturing, and the
 *  latest, which started while that capture ran. */
export type SessionState = {
  navigation?: SessionNavigation;
  initialization?: Promise<SessionNavigation>;
  backend?: SessionBackend;
  /** The latest turn, whatever its phase. */
  turn?: Turn;
  /** The turn whose before-snapshot is running, at most one per session. */
  capture?: Turn;
  /** The last claimed turn's finalize, queued behind the earlier ones. */
  finalize?: Promise<void>;
};

export type OmpUndoRedoDependencies = {
  /** Overrides how git runners are created, letting hosts and tests inject
   *  behavior (e.g. slowing captures to exercise the bounded handler path).
   *  Receives the canonical worktree and an optional fixed env (used for
   *  private per-workspace repositories). */
  gitRunnerFactory?: CwdGitRunnerFactory;
  /** How long the before_agent_start / agent_end / undo / redo handlers wait
   *  for an in-flight checkpoint capture before returning without it. The
   *  capture keeps running and the turn is finalized when it settles. Undo and
   *  redo also wait this long for a started run's late `agent_end`, and then
   *  for the host to report idle. */
  captureDeadlineMs?: number;
  /** How long a `tool_call` waits for the turn's before-snapshot, and a prompt
   *  for a running undo or redo. Must stay under the host's 30 s cap, which
   *  blocks the tool on timeout. A prompt's other waits come on top: up to
   *  `captureDeadlineMs` for its snapshot, and git resolving the repository. */
  toolCallDeadlineMs?: number;
  /** How long `agent_end` waits for the turn's finalize (after-snapshot and
   *  history write) before returning. Must stay under the host's 30 s handler
   *  cap; the finalize keeps running and undo/redo still wait on it. */
  finalizeDeadlineMs?: number;
};

/** Everything one extension copy shares across its sessions. A data holder:
 *  logic lives in the session modules, which take it as first parameter. */
export type ExtensionServices = {
  gitRunnerFactory: CwdGitRunnerFactory;
  captureDeadlineMs: number;
  toolCallDeadlineMs: number;
  finalizeDeadlineMs: number;
  retentionDays: number;
  privateRepositories: Map<string, PrivateRepoEntry>;
  ownerRegistry: CheckpointOwnerRegistry;
  /** Joined on the first navigation, not at load: a subagent's copy never
   *  builds one, so it never holds the process's runtime directory. */
  runtimeStore: RuntimeActionStateStore;
  gcQueue: GcQueue;
  leasePool: IndexLeasePool;
  bootEviction: Promise<void> | null;
  privateRetentionSweep: Promise<void> | null;
  /** One record per session id. Only `releaseLeftSession` removes one, and
   *  only once the session's finalize, initialization and capture settled (the
   *  only work that writes to a record it read before an `await`), the
   *  session is no longer current, and every field is empty. */
  sessions: Map<string, SessionState>;
  /** Turns started in this copy, across all its sessions: every session
   *  shares the workspace, so an after-snapshot still running when ANY next
   *  turn starts also holds that turn's edits, which makes it unrestorable.
   *  Never reset, so a session start cannot make a stale value match again. */
  turnSequence: number;
  /** Settles at the `agent_end` that closes the open run (`flags.run`).
   *  The host emits `agent_end` to extensions only after its own post-run
   *  maintenance, so `/undo` can find the host idle with the run's turn not
   *  yet claimed by a finalize; it waits on this. */
  runEnd: PromiseWithResolvers<void>;
  /** Turn work (captures, finalizes, session events) shutdown waits on. */
  activeOperations: Set<Promise<void>>;
  /** Background store gcs and retention sweeps: shutdown never waits on them
   *  (a repack can take minutes), but eviction defers to them too. */
  housekeepingOperations: Set<Promise<void>>;
  expirationPromises: Map<string, Promise<void>>;
  explicitActiveHashes: Set<string>;
  /** Sessions left by a switch whose release has not ended, each to its
   *  release's token: `liveSessionId` never refiles their records. Entries
   *  leave with their release, so the map holds at most the in-flight ones. */
  leavingSessions: Map<string, object>;
  /** Keyed `${sessionId}\0${reason}`: session ids are UUIDs, so the separator
   *  cannot collide. Never pruned: a re-resumed session is not notified again. */
  notifiedSessionReasons: Set<string>;
  flags: {
    /** Shutdown began: nothing new starts. A turn already finalizing may still
     *  record until `finalizesCut`. */
    closing: boolean;
    /** Shutdown stopped waiting for finalizes and suspends the navigations: one
     *  that completes now releases its checkpoint. */
    finalizesCut: boolean;
    /** OMP binds a separate copy of this extension to every in-process
     *  subagent session (`ctx.agent.kind === "sub"`); see `isMainSession`. */
    servesMainSession: boolean;
    servesSubagent: boolean;
    /** The host's agent loop. One per copy at a time, so not per session: a
     *  mid-run session switch must not strand it.
     *  - `open`: between `agent_start` and `agent_end`, or the `/new` or
     *    `/resume` that cut the run off.
     *  - `held`: the last `agent_end` held the turn open (`willContinue`, or
     *    any one under Pi, `runsEndAtSettle`): the host may run a continuation
     *    (retry, compaction resume, todo reminder) with no prompt of its own.
     *    Its `agent_start` reopens the run; anything else first settles the
     *    turn (`settleContinuation`). */
    run: "idle" | "open" | "held";
    /** A tool was called with no turn open, since the last turn opened. OMP
     *  queues `agent_start` behind this extension's running handlers but never
     *  `tool_call`, so it may be the next promptless run's: that turn's
     *  before-snapshot could hold the tool's edits. */
    toolBeforeTurn: boolean;
    /** This copy runs under Pi (`isPiSessionStart`): every `agent_end` holds
     *  the turn open, and `agent_settled` (or the next prompt, command or
     *  navigation) ends it. */
    runsEndAtSettle: boolean;
    pendingNavigationSourceSessionId: string | null;
  };
  gitRunnerFor(repository: GitRepository): GitRunner;
};

export function createServices(deps: OmpUndoRedoDependencies): ExtensionServices {
  const retentionDays = readRetentionDays();
  const privateRepositories = new Map<string, PrivateRepoEntry>();
  const gitRunnerFactory = deps.gitRunnerFactory ?? defaultGitRunnerFactory;
  const captureDeadlineMs = deps.captureDeadlineMs ?? DEFAULT_CAPTURE_DEADLINE_MS;
  const toolCallDeadlineMs = deps.toolCallDeadlineMs ?? DEFAULT_TOOL_CALL_DEADLINE_MS;
  const finalizeDeadlineMs = deps.finalizeDeadlineMs ?? DEFAULT_FINALIZE_DEADLINE_MS;
  function gitRunnerFor(repository: GitRepository): GitRunner {
    const entry =
      privateRepositories.get(repository.worktree) ?? privateRepositories.get(repository.commonDir);
    if (entry && "git" in entry && entry.git && entry.repository?.gitDir === repository.gitDir) {
      return entry.git;
    }
    return gitRunnerFactory(repository.worktree, snapshotRunnerEnv(repository));
  }
  const ownerRegistry = new CheckpointOwnerRegistry({
    resolveHostIdentity: localHostIdentity,
    resolveRuntimeScope: localRuntimeScope,
  });
  const runtimeStore = new RuntimeActionStateStore({ resolveRuntimeScope: localRuntimeScope });
  return {
    gitRunnerFactory,
    captureDeadlineMs,
    toolCallDeadlineMs,
    finalizeDeadlineMs,
    retentionDays,
    privateRepositories,
    ownerRegistry,
    runtimeStore,
    gcQueue: new GcQueue(gitRunnerFactory),
    leasePool: new IndexLeasePool(),
    bootEviction: null,
    privateRetentionSweep: null,
    sessions: new Map(),
    turnSequence: 0,
    runEnd: Promise.withResolvers<void>(),
    activeOperations: new Set(),
    housekeepingOperations: new Set(),
    expirationPromises: new Map(),
    explicitActiveHashes: new Set(),
    leavingSessions: new Map(),
    notifiedSessionReasons: new Set(),
    flags: {
      closing: false,
      finalizesCut: false,
      servesMainSession: false,
      servesSubagent: false,
      run: "idle",
      toolBeforeTurn: false,
      runsEndAtSettle: false,
      pendingNavigationSourceSessionId: null,
    },
    gitRunnerFor,
  };
}
