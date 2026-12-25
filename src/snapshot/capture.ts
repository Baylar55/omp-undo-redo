import type { CheckpointOwnerRegistry } from "../store/owners.js";
import type {
  FileCheckpointUnavailableReason,
  GitCheckpoint,
  GitRepository,
  GitRunner,
  PendingGitCheckpoint,
} from "../types.js";
import { pathExists } from "../infra/fs.js";
import { run } from "../infra/git-runner.js";
import { storeEnv, ownedPathsInWorktree } from "../store/git-store.js";
import { pinBorrowedObjects } from "../store/pinning.js";
import { persistentIndexKey } from "./index-leases.js";
import type { IndexLeasePool } from "./index-leases.js";
import { createSnapshotCommitFromLease, createSnapshotCommit } from "./tree.js";
import type { FindMovedOut, SnapshotResult } from "./tree.js";
import { movedOutFiles, nestedFiles } from "./nested-files.js";
import { newCheckpointId, checkpointRefs, releasePendingCheckpoint } from "./checkpoint-refs.js";

export type PrepareBeforeTurnResult =
  | { status: "git"; checkpoint: PendingGitCheckpoint }
  | { status: "session_only"; reason: FileCheckpointUnavailableReason };

type FinishAfterTurnResult =
  | { status: "git"; checkpoint: GitCheckpoint }
  | { status: "session_only"; reason: FileCheckpointUnavailableReason };

/** `repository`: the store-bound repository `git` was created for. */
export async function prepareBeforeTurn(
  git: GitRunner,
  repository: GitRepository,
  sessionId: string,
  pool: IndexLeasePool,
  ownerRegistry?: CheckpointOwnerRegistry,
): Promise<PrepareBeforeTurnResult> {
  // With the git dir removed mid-session, git would fall through to an
  // enclosing repository; a stat keeps the turn spawn-free.
  if (!(await pathExists(repository.gitDir))) {
    return { status: "session_only", reason: "not_repository" };
  }

  const ownership = ownerRegistry
    ? await ownerRegistry.ensureInitialized(repository, git)
    : "legacy";
  const checkpointId = newCheckpointId();
  const indexKey = persistentIndexKey(repository, sessionId);
  let lease = pool.checkOutIdleLease(indexKey);
  const ownedPaths = ownedPathsInWorktree(repository);
  let snapshot: SnapshotResult | undefined;
  if (lease) {
    snapshot = await createSnapshotCommitFromLease(
      git,
      lease,
      "omp-undo-redo: before turn",
      repository.gitDir,
      ownedPaths,
    );
    if (!("hash" in snapshot)) {
      await pool.releaseSnapshotIndexLease(lease);
      snapshot = undefined;
    }
  }
  if (!snapshot) {
    snapshot = await createSnapshotCommit(
      git,
      "omp-undo-redo: before turn",
      true,
      repository.gitDir,
      ownedPaths,
    );
    lease = "hash" in snapshot ? snapshot.snapshotIndexLease : undefined;
  }
  if (lease) pool.markLeaseInUse(lease, indexKey);
  if (!("hash" in snapshot)) {
    return {
      status: "session_only",
      reason: snapshot.reason === "invalid_head" ? "invalid_head" : "before_snapshot_failed",
    };
  }
  const [pinned, files] = await Promise.all([
    pinBorrowedObjects(git, repository, snapshot.tree),
    nestedFiles(git, repository.worktree, snapshot.tree, snapshot.commitless),
  ]);
  if (!pinned) {
    await pool.releaseSnapshotIndexLease(lease);
    return { status: "session_only", reason: "before_snapshot_failed" };
  }
  const { beforeRef } = checkpointRefs(sessionId, checkpointId, ownership, ownerRegistry?.ownerId);
  if (
    !(await run(
      git,
      ["update-ref", "-m", "omp-undo-redo: retain before checkpoint", beforeRef, snapshot.hash],
      { env: storeEnv(repository) },
    ))
  ) {
    await pool.releaseSnapshotIndexLease(lease);
    return {
      status: "session_only",
      reason: "before_ref_failed",
    };
  }
  // The lease stays checked out (`leasesInUse`) until finishAfterTurn returns it.
  return {
    status: "git",
    checkpoint: {
      kind: "git",
      repository,
      beforeHash: snapshot.hash,
      beforeRef,
      checkpointId,
      ...(lease ? { snapshotIndexLease: lease } : {}),
      ...(files.size > 0 ? { nestedFiles: files } : {}),
      parentLeafId: null,
    },
  };
}

export async function finishAfterTurn(
  git: GitRunner,
  before: Pick<
    PendingGitCheckpoint,
    "repository" | "beforeHash" | "beforeRef" | "snapshotIndexLease" | "nestedFiles"
  >,
  parentLeafId: string | null,
  leafId: string | null,
  pool: IndexLeasePool,
): Promise<FinishAfterTurnResult> {
  let snapshot: SnapshotResult;
  let lease = before.snapshotIndexLease;
  const ownedPaths = ownedPathsInWorktree(before.repository);
  const files = before.nestedFiles;
  const findMovedOut: FindMovedOut | undefined =
    files &&
    ((tree) => movedOutFiles(git, before.repository.worktree, files, before.beforeHash, tree));
  if (lease) {
    snapshot = await createSnapshotCommitFromLease(
      git,
      lease,
      "omp-undo-redo: after turn",
      before.repository.gitDir,
      ownedPaths,
      findMovedOut,
    );
    if (!("hash" in snapshot)) {
      // HEAD moved (or another failure occurred) since the turn began: the
      // retained alternate index is stale, so drop it and fall back to a fresh
      // snapshot whose index replaces it in the pool, sparing the next turn a
      // second full re-hash. No pool key means the lease was released meanwhile
      // (shutdown): nothing to retain then.
      const key = pool.leaseKeyInUse(lease);
      await pool.releaseSnapshotIndexLease(lease);
      snapshot = await createSnapshotCommit(
        git,
        "omp-undo-redo: after turn",
        key !== undefined,
        before.repository.gitDir,
        ownedPaths,
        findMovedOut,
      );
      lease = "hash" in snapshot ? snapshot.snapshotIndexLease : undefined;
      if (lease && key !== undefined) pool.markLeaseInUse(lease, key);
    }
    // On success the lease index now reflects the after-state and stays in the
    // persistent cache for the next turn's before snapshot.
  } else {
    snapshot = await createSnapshotCommit(
      git,
      "omp-undo-redo: after turn",
      false,
      before.repository.gitDir,
      ownedPaths,
      findMovedOut,
    );
  }
  const pending = { ...before, snapshotIndexLease: lease };
  if (!("hash" in snapshot)) {
    await releasePendingCheckpoint(git, pending, pool);
    return {
      status: "session_only",
      reason: snapshot.reason === "invalid_head" ? "invalid_head" : "after_snapshot_failed",
    };
  }
  if (!(await pinBorrowedObjects(git, before.repository, snapshot.tree))) {
    await releasePendingCheckpoint(git, pending, pool);
    return { status: "session_only", reason: "after_snapshot_failed" };
  }
  const afterRef = before.beforeRef.replace(/\/before$/, "/after");
  if (
    !(await run(
      git,
      ["update-ref", "-m", "omp-undo-redo: retain after checkpoint", afterRef, snapshot.hash],
      { env: storeEnv(before.repository) },
    ))
  ) {
    await releasePendingCheckpoint(git, pending, pool);
    return { status: "session_only", reason: "after_ref_failed" };
  }
  await pool.returnLeaseToPool(lease);
  return {
    status: "git",
    checkpoint: {
      kind: "git",
      repository: before.repository,
      beforeHash: before.beforeHash,
      beforeRef: before.beforeRef,
      afterHash: snapshot.hash,
      afterRef,
      parentLeafId,
      leafId,
    },
  };
}
