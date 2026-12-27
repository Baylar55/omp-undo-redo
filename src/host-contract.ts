import type { SessionEntryLike } from "./types.js";

export type AnyContext = {
  cwd: string;
  sessionManager: {
    getSessionId(): string;
    getLeafId(): string | null;
    getBranch(fromId?: string): SessionEntryLike[];
    getEntry(id: string): SessionEntryLike | undefined;
    /** Absent in test doubles; see `continuationOf`. */
    getHeader?(): unknown;
  };
  ui?: {
    notify(message: string, level: "info" | "warning" | "error"): void;
  };
  /** Set by OMP 18.3.2+; hosts that don't set it (Pi included) read as the main agent. */
  agent?: { kind: "main" | "sub" };
};

/** A command context's two idle signals. `waitForIdle` ends with the agent
 *  loop; `isIdle` stays false until the host's post-run work is done too. */
export type CommandHost = { waitForIdle(): Promise<void>; isIdle(): boolean };

/** Pi (0.65+) tags every `session_start` with a `reason`; OMP's carries none.
 *  Pi differs from OMP in three ways the host layer handles:
 *  - its `agent_end` has no `willContinue`: retries and compaction resumes run
 *    as more `agent_start`/`agent_end` loops of one run, and (0.80.4+) one
 *    `agent_settled` ends the run, so every `agent_end` holds the turn open;
 *  - `/new`, `/resume` and fork shut this copy down (`session_shutdown` with
 *    that `reason`) and start a new one (`session_start`), with no
 *    `session_switch`;
 *  - the pre-fork event is `session_before_fork`, not `session_before_branch`. */
// ponytail: any string `reason` counts, not Pi's current five: a new Pi reason
// must not silently bring back finalizing at `agent_end`. Bet: OMP's
// `session_start` never gains a `reason`; if it does, OMP turns stay open until
// the next prompt, command or quit (undo still correct).
export function isPiSessionStart(event: unknown): boolean {
  return typeof event === "object" && event !== null && "reason" in event
    ? typeof event.reason === "string"
    : false;
}

/** Pi's `session_shutdown` for `/new`, `/resume` or fork: a session navigation
 *  committed (its cancellable pre-event passed), which clears redo. `quit` and
 *  `reload` keep it, as a restart does; OMP's reasonless shutdown and any
 *  reason Pi adds later keep it too, the safe default. */
export function leavesSessionOnShutdown(event: unknown): boolean {
  if (typeof event !== "object" || event === null || !("reason" in event)) return false;
  return event.reason === "new" || event.reason === "resume" || event.reason === "fork";
}

/** OMP 18.20+ moves a session it cannot keep writing (another live process
 *  holds its file, or the file changed on disk) to a new session id, with no
 *  event: `getSessionId()` just changes. The new header's `continuationOf`
 *  names the id it continues; `/resume` of the old session opens that copy. */
export function continuationOf(ctx: AnyContext): string | undefined {
  const header = ctx.sessionManager.getHeader?.();
  if (typeof header !== "object" || header === null || !("continuationOf" in header)) {
    return undefined;
  }
  return typeof header.continuationOf === "string" ? header.continuationOf : undefined;
}

export const DEFAULT_CAPTURE_DEADLINE_MS = 3_000;

export const DEFAULT_TOOL_CALL_DEADLINE_MS = 25_000;

export const DEFAULT_FINALIZE_DEADLINE_MS = 25_000;

/** `session_shutdown`'s own deadline. OMP caps the handler at 2 s and then
 *  exits; the margin covers the fallback lease removal. */
export const SHUTDOWN_BUDGET_MS = 1_500;

/** How long shutdown waits for in-flight captures and finalizes, within
 *  SHUTDOWN_BUDGET_MS: the checkpoint releases and the owner-lease check after
 *  it need the rest. A turn recorded by then keeps its file undo. */
export const SHUTDOWN_TURN_DRAIN_MS = 1_000;

/** `customType` of the entry a host appends when a session exits; the
 *  effective leaf skips it. */
export const SESSION_EXIT_CUSTOM_TYPE = "session_exit";

// Hosts (OMP, Pi) never leave the leaf on a user or custom_message entry:
// they land on its parent and move the text to the editor. Accepting the
// parent for any custom_message covers hosts that exempt skill prompts
// (those land on the target, which is accepted too).
export function landsOnParent(target: SessionEntryLike | undefined): target is SessionEntryLike {
  return (
    target !== undefined &&
    ((target.type === "message" && target.message?.role === "user") ||
      target.type === "custom_message")
  );
}
