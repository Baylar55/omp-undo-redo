import type { PendingTurnCheckpoint } from "../types.js";

type TurnState =
  /** Started; its before-snapshot is not running yet. */
  | { phase: "opening" }
  /** The before-snapshot is running. Past its deadline, so is the agent. */
  | { phase: "capturing" }
  /** Holds its checkpoint until `agent_end`. */
  | { phase: "ready"; checkpoint: PendingTurnCheckpoint }
  /** `agent_end` claimed it: the checkpoint is its finalize's alone, null
   *  while the before-snapshot still runs. */
  | { phase: "finalizing"; checkpoint: PendingTurnCheckpoint | null }
  /** Its finalize took the checkpoint, or it was abandoned. */
  | { phase: "closed" };

/** One prompt's turn. The phase is the turn's, not the session's: a turn can
 *  still be capturing or finalizing while the next one runs. Each change of
 *  phase is one synchronous method (`npm run lint` refuses `async` here), so
 *  no `await` can split it. Host events may repeat or never come, so `claim`
 *  and `abandon` accept any phase; the others throw on a phase this
 *  extension's own code must never call them in. */
export class Turn {
  private state: TurnState = { phase: "opening" };
  private snapshot: Promise<void> = Promise.resolve();
  /** A tool ran before the before-snapshot finished, which may then hold the
   *  turn's own edits: it is discarded instead of recorded as the baseline. */
  late = false;
  /** Set on a turn `agent_start` opened, whose handler OMP does not wait for:
   *  settles once the turn left `opening` (or failed to). Never rejects. */
  opening?: Promise<void>;

  /** `startLeaf`: the leaf the turn started from; every checkpoint it is given
   *  carries it as `parentLeafId`. */
  constructor(readonly startLeaf: string | null) {}

  get phase(): TurnState["phase"] {
    return this.state.phase;
  }

  /** No `agent_end` claimed it yet: a message steered into the run, or a
   *  continuation of it, joins this turn. */
  get open(): boolean {
    return this.state.phase !== "finalizing" && this.state.phase !== "closed";
  }

  /** Settles once the before-snapshot did, its checkpoint delivered or
   *  released. Never rejects. */
  get captured(): Promise<void> {
    return this.snapshot;
  }

  /** The checkpoint of a turn with no usable before-snapshot: its boundary
   *  still counts, or undo would rewind it along with the turn before. */
  boundaryOnly(): PendingTurnCheckpoint {
    return { kind: "session", reason: "before_snapshot_failed", parentLeafId: this.startLeaf };
  }

  startCapture(captured: Promise<void>): void {
    if (this.state.phase !== "opening") throw this.illegal("startCapture");
    this.snapshot = captured;
    this.state = { phase: "capturing" };
  }

  /** Delivers the turn's checkpoint. False when nothing will ever take it (the
   *  turn was abandoned): the caller releases it. */
  settle(checkpoint: PendingTurnCheckpoint): boolean {
    if (this.state.phase === "closed") return false;
    if ("checkpoint" in this.state && this.state.checkpoint) throw this.illegal("settle");
    this.state = { phase: this.state.phase === "finalizing" ? "finalizing" : "ready", checkpoint };
    return true;
  }

  /** For `agent_end`: true for the one caller that must finalize this turn.
   *  One that ended while still `opening` (the host stopped waiting for
   *  `before_agent_start`) gets no snapshot: it would hold the turn's edits. */
  claim(): boolean {
    const { state } = this;
    if (state.phase === "finalizing" || state.phase === "closed") return false;
    let checkpoint: PendingTurnCheckpoint | null = null;
    if (state.phase === "ready") checkpoint = state.checkpoint;
    else if (state.phase === "opening") checkpoint = this.boundaryOnly();
    this.state = { phase: "finalizing", checkpoint };
    return true;
  }

  /** For the claiming finalize, after `captured`. Null when the capture
   *  released the checkpoint itself (shutdown, a restarted session). */
  take(): PendingTurnCheckpoint | null {
    if (this.state.phase !== "finalizing") throw this.illegal("take");
    const { checkpoint } = this.state;
    this.state = { phase: "closed" };
    return checkpoint;
  }

  /** No `agent_end` will claim this turn. Returns the checkpoint the caller
   *  must release. A claimed turn is left to its finalize. */
  abandon(): PendingTurnCheckpoint | undefined {
    const { state } = this;
    if (state.phase === "finalizing") return undefined;
    this.state = { phase: "closed" };
    return state.phase === "ready" ? state.checkpoint : undefined;
  }

  private illegal(method: string): Error {
    return new Error(`Turn.${method}() while ${this.state.phase}`);
  }
}
