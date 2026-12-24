import type {
  GitCheckpoint,
  GitRepository,
  GitRunner,
  GitRunnerFactory,
  ManualRestore,
  NavigationPort,
  NavigationResult,
  NavigationState,
  RestoreIntent,
  SessionOnlyCheckpoint,
  TreeNavigationResult,
  TurnCheckpoint,
} from "../types.js";
import { HISTORY_REF_ROOT } from "../store/refs.js";
import { ownedPathsInWorktree } from "../store/git-store.js";
import { checkpointRefsIntact, releaseCheckpoints } from "../snapshot/checkpoint-refs.js";
import { applyCheckpoint } from "../snapshot/restore.js";
import type { CheckpointApplyResult } from "../snapshot/restore.js";
import { landsOnParent } from "../host-contract.js";

type ExpectedTreeNavigation = {
  /** Every leaf the host may land on for this target. */
  landingLeafIds: ReadonlyArray<string | null>;
};

type ApplyCheckpoint = (
  checkpoint: GitCheckpoint,
  sourceHash: string,
  targetHash: string,
) => Promise<CheckpointApplyResult>;

export type RestoreIntentPort = {
  save(intent: RestoreIntent): Promise<void>;
  clear(): Promise<void>;
};

type SessionPort = Omit<NavigationPort, "navigateTree"> & {
  navigateTree?: NavigationPort["navigateTree"];
};

export class SessionNavigation {
  private checkpoints: TurnCheckpoint[] = [];
  private currentIndex = -1;
  private navigateTree: NavigationPort["navigateTree"] = async () => ({ cancelled: true });
  private expectedTreeNavigation: ExpectedTreeNavigation | null = null;
  private readonly gitForRepository: GitRunnerFactory;
  private navigationTail: Promise<void> = Promise.resolve();
  private restoreTail: Promise<void> = Promise.resolve();
  private stateChanged: (state: NavigationState) => Promise<void>;
  private readonly applyGit: ApplyCheckpoint;
  private intents: RestoreIntentPort;
  private isSuspended = false;

  constructor(
    port: SessionPort,
    git: GitRunner,
    gitFactory?: undefined,
    stateChanged?: (state: NavigationState) => Promise<void>,
    applyGit?: ApplyCheckpoint,
    intents?: RestoreIntentPort,
  );
  constructor(
    port: SessionPort,
    git: undefined,
    gitFactory: GitRunnerFactory,
    stateChanged?: (state: NavigationState) => Promise<void>,
    applyGit?: ApplyCheckpoint,
    intents?: RestoreIntentPort,
  );
  constructor(
    private readonly port: SessionPort,
    git: GitRunner | undefined,
    gitFactory?: GitRunnerFactory,
    stateChanged?: (state: NavigationState) => Promise<void>,
    applyGit?: ApplyCheckpoint,
    intents?: RestoreIntentPort,
  ) {
    // The overloads guarantee one of `git` / `gitFactory`.
    this.gitForRepository = gitFactory ?? ((_repository: GitRepository) => git!);
    this.stateChanged = stateChanged ?? (async () => undefined);
    this.applyGit =
      applyGit ??
      ((checkpoint, sourceHash, targetHash) =>
        applyCheckpoint(
          this.gitForRepository(checkpoint.repository),
          sourceHash,
          targetHash,
          false,
          ownedPathsInWorktree(checkpoint.repository),
        ));
    this.intents = intents ?? { save: async () => undefined, clear: async () => undefined };
    if (port.navigateTree) this.navigateTree = port.navigateTree.bind(port);
  }

  /** Teardown-only: runs outside the navigation chain. Callers guarantee no
   *  concurrent undo/redo/turn finalization touches this instance yet
   *  (initializeNavigation owns the object until it publishes it). */
  restoreState(state: NavigationState): void {
    this.checkpoints = [...state.checkpoints];
    this.currentIndex = state.currentIndex;
  }

  snapshot(): NavigationState {
    return { checkpoints: [...this.checkpoints], currentIndex: this.currentIndex };
  }

  /** False when the state could not be saved. Never saves once suspended:
   *  work still queued would persist the emptied state, deleting the file. */
  private async persistState(): Promise<boolean> {
    if (this.isSuspended) return false;
    return this.stateChanged({
      checkpoints: [...this.checkpoints],
      currentIndex: this.currentIndex,
    }).then(
      () => true,
      () => false,
    );
  }

  setNavigateTree(navigateTree: NavigationPort["navigateTree"]): void {
    this.navigateTree = navigateTree;
  }

  private serializeNavigation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.navigationTail.then(operation);
    this.navigationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private serializeRestore(operation: () => Promise<NavigationResult>): Promise<NavigationResult> {
    const result = this.serializeNavigation(operation);
    this.restoreTail = this.navigationTail;
    return result;
  }

  /** Settles once no undo or redo is left, one asked for meanwhile included.
   *  Never rejects. */
  async restored(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.restoreTail;
      await tail;
    } while (tail !== this.restoreTail);
  }

  private async navigateTo(targetId: string): Promise<TreeNavigationResult> {
    const target = this.port.getEntry(targetId);
    this.expectedTreeNavigation = {
      landingLeafIds: landsOnParent(target) ? [targetId, target.parentId] : [targetId],
    };
    try {
      return await this.navigateTree(targetId);
    } catch {
      return { cancelled: true };
    } finally {
      this.expectedTreeNavigation = null;
    }
  }

  async handleSessionTreeNavigation(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): Promise<void> {
    // Must run before any queueing: the host awaits this handler inside its
    // navigateTree call, so an undo/redo's own navigation has to be recognized
    // synchronously or it would deadlock against itself on navigationTail.
    // By landing leaf only: the host first appends pending `!cmd` output, so
    // its oldLeafId may not be the leaf the navigation started from.
    const expected = this.expectedTreeNavigation;
    if (expected?.landingLeafIds.includes(newLeafId)) {
      this.expectedTreeNavigation = null;
      return;
    }
    if (oldLeafId === newLeafId) return;
    const invalidation = this.serializeNavigation(() => this.performInvalidateRedo());
    // During our own navigation the chain is waiting on this handler.
    if (!expected) await invalidation;
  }

  async invalidateRedo(): Promise<void> {
    await this.serializeNavigation(() => this.performInvalidateRedo());
  }

  private async performInvalidateRedo(): Promise<void> {
    const discarded = this.checkpoints.splice(this.currentIndex + 1);
    await this.persistState();
    await this.releaseFileCheckpoints(discarded);
  }

  private async releaseFileCheckpoints(entries: readonly TurnCheckpoint[]): Promise<void> {
    await releaseCheckpoints(
      this.gitForRepository,
      entries.filter((entry): entry is GitCheckpoint => entry.kind === "git"),
    );
  }

  /** A session-only turn is a hole in the file history, not a reason to
   *  discard the turns around it. The one genuinely unrestorable case — an
   *  after-snapshot that raced the next turn's edits — is detected where it
   *  happens and recorded as `file_history_gap` for that turn alone.
   *  Checkpoints on the far side of a hole stay restorable: `applyCheckpoint`
   *  patches instead of checking out, so an un-snapshotted turn's edits
   *  survive when they are disjoint and produce a `conflict` when they are
   *  not. */
  async recordTurnEnd(checkpoint: TurnCheckpoint): Promise<void> {
    await this.serializeNavigation(() => this.performRecordTurnEnd(checkpoint));
  }

  private async performRecordTurnEnd(checkpoint: TurnCheckpoint): Promise<void> {
    // No save will ever reference it: release its refs instead of orphaning them.
    if (this.isSuspended) return this.releaseFileCheckpoints([checkpoint]);
    const discarded = this.checkpoints.splice(
      this.currentIndex + 1,
      this.checkpoints.length - this.currentIndex - 1,
    );
    this.checkpoints.push(checkpoint);
    this.currentIndex = this.checkpoints.length - 1;
    await this.persistState();
    await this.releaseFileCheckpoints(discarded);
  }

  /** True once `suspend` ran: its state is gone and nothing it does is saved. */
  get suspended(): boolean {
    return this.isSuspended;
  }

  /** Teardown-only: runs outside the navigation chain (suspend/resume path).
   *  Work already queued still runs; `isSuspended` keeps it from saving. */
  async suspend(): Promise<void> {
    this.isSuspended = true;
    const checkpoints = this.checkpoints;
    this.checkpoints = [];
    this.currentIndex = -1;
    await releaseCheckpoints(
      this.gitForRepository,
      checkpoints.filter(
        (checkpoint): checkpoint is GitCheckpoint =>
          checkpoint.kind === "git" && !checkpoint.beforeRef.startsWith(HISTORY_REF_ROOT),
      ),
    );
  }

  /** Moves this navigation to the session id its session continues under:
   *  `adopt` renames the checkpoints into that session's namespace, and this
   *  state and every later save and intent go to `ports`. Serialized, so no
   *  undo, redo or recorded turn straddles the move. */
  async rekey(
    adopt: (checkpoints: readonly TurnCheckpoint[]) => Promise<TurnCheckpoint[]>,
    ports: { stateChanged: (state: NavigationState) => Promise<void>; intents: RestoreIntentPort },
  ): Promise<void> {
    await this.serializeNavigation(async () => {
      this.stateChanged = ports.stateChanged;
      this.intents = ports.intents;
      // Empty (nothing recorded, or suspended meanwhile): saving it would
      // delete the new session's history file instead.
      if (this.checkpoints.length === 0) return;
      this.checkpoints = await adopt(this.checkpoints);
      await this.persistState();
    });
  }

  private async navigateSession(targetId: string | null): Promise<boolean> {
    if (!targetId) return true;
    const result = await this.navigateTo(targetId);
    return !result.cancelled;
  }

  /** Where undo navigates to: the leaf the turn started from. A turn that
   *  started on an empty session has none; the root of its branch stands in
   *  (`getBranch(leafId)[0]`, the turn's first entry). A root has no parent,
   *  so when it is a user message the host lands on that parent: the empty
   *  session. */
  private undoTarget(checkpoint: TurnCheckpoint): string | null {
    if (checkpoint.parentLeafId !== null) return checkpoint.parentLeafId;
    if (checkpoint.leafId === null) return null;
    return this.port.getBranch(checkpoint.leafId)[0]?.id ?? null;
  }

  private sessionOnlyResult(checkpoint: SessionOnlyCheckpoint): NavigationResult {
    return { status: "moved", files: "unavailable", reason: checkpoint.reason };
  }

  /** A checkpoint outside the history namespace (its promotion failed, or the
   *  turn was running) can lose its refs under a live runtime: another
   *  runtime reaps owner refs whose lease went 7 days unrefreshed (suspend,
   *  clock skew), and gc then prunes the snapshots. Becomes a hole here, so
   *  the undo moves past it instead of failing at it for good.
   *  shortcut: a missing ref means a hole even while gc has not yet pruned the
   *  snapshots (restorable by luck); revisit if users lose just-reaped turns. */
  private async holeIfRemoved(index: number): Promise<TurnCheckpoint> {
    const checkpoint = this.checkpoints[index];
    if (checkpoint.kind === "session" || checkpoint.beforeRef.startsWith(HISTORY_REF_ROOT))
      return checkpoint;
    if (await checkpointRefsIntact(this.gitForRepository(checkpoint.repository), checkpoint))
      return checkpoint;
    const hole: SessionOnlyCheckpoint = {
      kind: "session",
      reason: "checkpoint_removed",
      parentLeafId: checkpoint.parentLeafId,
      leafId: checkpoint.leafId,
    };
    this.checkpoints[index] = hole;
    await this.persistState();
    await this.releaseFileCheckpoints([checkpoint]);
    return hole;
  }

  private async applyFileCheckpoint(
    checkpoint: GitCheckpoint,
    target: "before" | "after",
  ): Promise<CheckpointApplyResult> {
    const { sourceHash, targetHash } = this.manualRestore(checkpoint, target);
    return this.applyGit(checkpoint, sourceHash, targetHash);
  }

  /** Restoring the `target` snapshot: the snapshots a user restores from by
   *  hand when `failed` left the files between them. */
  private manualRestore(
    checkpoint: GitCheckpoint,
    target: "before" | "after",
    failed?: CheckpointApplyResult,
  ): ManualRestore {
    const { storeDir } = checkpoint.repository;
    const savedEdits = failed?.status === "failed" ? failed.savedEdits : undefined;
    return target === "before"
      ? {
          storeDir,
          sourceHash: checkpoint.afterHash,
          targetHash: checkpoint.beforeHash,
          savedEdits,
        }
      : {
          storeDir,
          sourceHash: checkpoint.beforeHash,
          targetHash: checkpoint.afterHash,
          savedEdits,
        };
  }

  private async saveIntent(direction: "undo" | "redo", checkpoint: GitCheckpoint): Promise<void> {
    const { beforeRef, beforeHash, afterRef, afterHash } = checkpoint;
    await this.intents
      .save({ direction, beforeRef, beforeHash, afterRef, afterHash })
      .catch(() => undefined);
  }

  private async clearIntent(): Promise<void> {
    await this.intents.clear().catch(() => undefined);
  }

  private restoredResult(applied: {
    restoredFiles: string[];
    nestedRepositories: string[];
    unreadableFiles: string[];
  }): NavigationResult {
    const { restoredFiles, nestedRepositories, unreadableFiles } = applied;
    return nestedRepositories.length > 0 || unreadableFiles.length > 0
      ? { status: "moved", files: "partial", restoredFiles, nestedRepositories, unreadableFiles }
      : { status: "moved", files: "restored", restoredFiles };
  }

  private restoreFailedResult(
    applied: Exclude<CheckpointApplyResult, { status: "applied" }>,
    restore: ManualRestore,
  ): NavigationResult {
    if (applied.status === "conflict") {
      return {
        status: "git_failed",
        failure: "conflict",
        conflictedFiles: applied.conflictedFiles,
      };
    }
    if (applied.status === "linked") {
      return { status: "git_failed", failure: "linked", linkedFiles: applied.linkedFiles };
    }
    if (applied.interrupted) return { status: "git_failed", failure: "interrupted", ...restore };
    return { status: "git_failed", failure: "failed" };
  }

  undo(): Promise<NavigationResult> {
    return this.serializeRestore(() => this.performUndo());
  }

  private async performUndo(): Promise<NavigationResult> {
    if (this.currentIndex < 0) return { status: "empty" };
    const checkpoint = await this.holeIfRemoved(this.currentIndex);
    // Resolved before any file is written: a host read that throws leaves nothing half done.
    const target = this.undoTarget(checkpoint);
    if (checkpoint.kind === "session") {
      if (!(await this.navigateSession(target))) return { status: "cancelled" };
      this.currentIndex--;
      await this.persistState();
      return this.sessionOnlyResult(checkpoint);
    }

    await this.saveIntent("undo", checkpoint);
    const applied = await this.applyFileCheckpoint(checkpoint, "before");
    if (applied.status !== "applied") {
      await this.clearIntent();
      return this.restoreFailedResult(applied, this.manualRestore(checkpoint, "before", applied));
    }
    if (!(await this.navigateSession(target))) {
      const compensated = await this.applyFileCheckpoint(checkpoint, "after");
      // Cleared even when this fails: the next load could find the files at
      // the target and move the cursor, completing the navigation just
      // cancelled, or misjudge files the user has since fixed by hand. The
      // result names the snapshots to restore from instead.
      await this.clearIntent();
      if (compensated.status !== "applied")
        return {
          status: "rollback_failed",
          ...this.manualRestore(checkpoint, "before", compensated),
        };
      return { status: "cancelled" };
    }
    this.currentIndex--;
    // Unsaved, the cursor dies with the process: the intent lets the next load move it.
    if (await this.persistState()) await this.clearIntent();
    return this.restoredResult(applied);
  }

  redo(): Promise<NavigationResult> {
    return this.serializeRestore(() => this.performRedo());
  }

  private async performRedo(): Promise<NavigationResult> {
    if (this.currentIndex >= this.checkpoints.length - 1) return { status: "empty" };
    const checkpoint = await this.holeIfRemoved(this.currentIndex + 1);
    if (checkpoint.kind === "session") {
      if (!(await this.navigateSession(checkpoint.leafId))) return { status: "cancelled" };
      this.currentIndex++;
      await this.persistState();
      return this.sessionOnlyResult(checkpoint);
    }

    await this.saveIntent("redo", checkpoint);
    const applied = await this.applyFileCheckpoint(checkpoint, "after");
    if (applied.status !== "applied") {
      await this.clearIntent();
      return this.restoreFailedResult(applied, this.manualRestore(checkpoint, "after", applied));
    }
    if (!(await this.navigateSession(checkpoint.leafId))) {
      const compensated = await this.applyFileCheckpoint(checkpoint, "before");
      // Cleared even when this fails: see performUndo.
      await this.clearIntent();
      if (compensated.status !== "applied")
        return {
          status: "rollback_failed",
          ...this.manualRestore(checkpoint, "after", compensated),
        };
      return { status: "cancelled" };
    }
    this.currentIndex++;
    if (await this.persistState()) await this.clearIntent();
    return this.restoredResult(applied);
  }
}
