import type {
  FileCheckpointUnavailableReason,
  GitCheckpoint,
  GitRepository,
  SessionOnlyCheckpoint,
  RestoreIntent,
} from "../types.js";
import { UNAVAILABLE_REASONS } from "../types.js";
import { checkpointNamespace } from "../infra/paths.js";
import { historyRefPrefix } from "../store/refs.js";

export const HISTORY_SCHEMA_CURRENT = 3;

/** `load()` rejects larger files, so `save()` must never write one. */
export const MAX_HISTORY_BYTES = 4 * 1024 * 1024;

export const GIT_OBJECT_ID = /^[0-9a-f]{40,64}$/;

export const HASH = /^[0-9a-f]{64}$/;

/** What follows the session's history ref prefix: one checkpoint id (16 hex
 *  today, a UUID from older versions). Hand-edited names must never carry a
 *  space or newline into an `update-ref --stdin` batch. */
const HISTORY_REF_TAIL = /^[0-9a-z-]+\/before$/;

/** A git checkpoint as stored: the repository is the live one, never persisted per row. */
export type StoredGitCheckpoint = Omit<GitCheckpoint, "repository">;

/** A session row as stored: a newer version may have written a reason this
 *  version does not know, so it is any string until `load()` maps it. */
export type StoredSessionCheckpoint = Omit<SessionOnlyCheckpoint, "reason"> & { reason: string };

export type StoredCheckpoint = StoredSessionCheckpoint | StoredGitCheckpoint;

export function isUnavailableReason(reason: string): reason is FileCheckpointUnavailableReason {
  return (UNAVAILABLE_REASONS as readonly string[]).includes(reason);
}

/** The turns a session made in one worktree. */
type WorktreeHistory = {
  repository: GitRepository;
  checkpoints: StoredCheckpoint[];
  currentIndex: number;
};

export type StoredHistory = WorktreeHistory & {
  schemaVersion: number;
  sessionHash: string;
  lastAccessedAt?: string;
  /** The session's turns in other linked worktrees, which share the store and
   *  so this file, the last used first; absent without any. Versions up to
   *  1.8.1 ignore the field and drop it on their next save. */
  otherWorktrees?: WorktreeHistory[];
};

export function unavailableCheckpoint(checkpoint: StoredCheckpoint): SessionOnlyCheckpoint {
  return {
    kind: "session",
    reason: "resumed_checkpoint_unavailable",
    parentLeafId: checkpoint.parentLeafId,
    leafId: checkpoint.leafId,
  };
}

export function storedGitCheckpoint(checkpoint: StoredGitCheckpoint): StoredGitCheckpoint {
  return {
    kind: "git",
    beforeHash: checkpoint.beforeHash,
    afterHash: checkpoint.afterHash,
    beforeRef: checkpoint.beforeRef,
    afterRef: checkpoint.afterRef,
    parentLeafId: checkpoint.parentLeafId,
    leafId: checkpoint.leafId,
  };
}

/** Builds the document `load()` will accept. Over MAX_HISTORY_BYTES it drops
 *  the turns of other worktrees first, the longest unused before the rest, then
 *  the checkpoints older than the current one, then the newest redo
 *  entries, and never the checkpoint at `currentIndex`, which the shifted
 *  index keeps naming. At least one checkpoint always stays, so a single row
 *  larger than the cap (megabyte-sized leaf ids) is still written and `load()`
 *  reports it unusable: failing closed beats leaving an older, stale file. */
export function boundedHistory(stored: StoredHistory): StoredHistory {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const sizes = stored.checkpoints.map(bytes);
  // `[a,b]` = brackets (in the empty document) + elements + (n - 1) commas.
  let total =
    bytes({ ...stored, checkpoints: [] }) +
    sizes.reduce((sum, size) => sum + size, 0) +
    Math.max(sizes.length - 1, 0);
  if (total > MAX_HISTORY_BYTES && stored.otherWorktrees) {
    const kept = stored.otherWorktrees.slice(0, -1);
    return boundedHistory({ ...stored, otherWorktrees: kept.length > 0 ? kept : undefined });
  }
  let start = 0;
  let end = sizes.length;
  while (total > MAX_HISTORY_BYTES && end - start > 1) {
    if (start < stored.currentIndex) total -= sizes[start++] + 1;
    else total -= sizes[--end] + 1;
  }
  if (start === 0 && end === sizes.length) return stored;
  return {
    ...stored,
    checkpoints: stored.checkpoints.slice(start, end),
    currentIndex: stored.currentIndex - start,
  };
}

export function isRestoreIntent(value: unknown): value is RestoreIntent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.direction === "undo" || candidate.direction === "redo") &&
    ["beforeRef", "beforeHash", "afterRef", "afterHash"].every(
      (key) => typeof candidate[key] === "string",
    )
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isRepository(value: unknown): value is GitRepository {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.worktree === "string" &&
    typeof candidate.gitDir === "string" &&
    typeof candidate.commonDir === "string"
  );
}

/** Any string `reason` is accepted and kept as read, so a load's write-back
 *  preserves a newer version's reason. */
function isSessionCheckpoint(value: unknown): value is StoredSessionCheckpoint {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === "session" &&
    typeof candidate.reason === "string" &&
    isNullableString(candidate.parentLeafId) &&
    isNullableString(candidate.leafId)
  );
}

function isGitCheckpoint(value: unknown, refPrefix: string): value is StoredGitCheckpoint {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === "git" &&
    typeof candidate.beforeHash === "string" &&
    GIT_OBJECT_ID.test(candidate.beforeHash) &&
    typeof candidate.afterHash === "string" &&
    GIT_OBJECT_ID.test(candidate.afterHash) &&
    typeof candidate.beforeRef === "string" &&
    candidate.beforeRef.startsWith(refPrefix) &&
    HISTORY_REF_TAIL.test(candidate.beforeRef.slice(refPrefix.length)) &&
    typeof candidate.afterRef === "string" &&
    candidate.afterRef === candidate.beforeRef.replace(/\/before$/, "/after") &&
    isNullableString(candidate.parentLeafId) &&
    isNullableString(candidate.leafId)
  );
}

export function sameRepository(left: GitRepository, right: GitRepository): boolean {
  return (
    left.worktree === right.worktree &&
    left.gitDir === right.gitDir &&
    left.commonDir === right.commonDir
  );
}

function parseWorktreeHistory(value: unknown, refPrefix: string): WorktreeHistory | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (
    !isRepository(candidate.repository) ||
    !Array.isArray(candidate.checkpoints) ||
    !Number.isInteger(candidate.currentIndex)
  )
    return null;
  if (
    !candidate.checkpoints.every(
      (checkpoint) => isSessionCheckpoint(checkpoint) || isGitCheckpoint(checkpoint, refPrefix),
    )
  )
    return null;
  const checkpoints = (candidate.checkpoints as StoredCheckpoint[]).map(
    (checkpoint): StoredCheckpoint =>
      checkpoint.kind === "session" ? checkpoint : storedGitCheckpoint(checkpoint),
  );
  const currentIndex = candidate.currentIndex as number;
  if (currentIndex < -1 || currentIndex >= checkpoints.length) return null;
  return { repository: candidate.repository, checkpoints, currentIndex };
}

/** The stored history as seen from `repository`: with no checkpoints when the
 *  session has only been used in other worktrees of it (`otherWorktrees`).
 *  Those lose their redo, as on any move to another folder. */
export function parseHistory(
  value: unknown,
  sessionId: string,
  repository: GitRepository,
): StoredHistory | null {
  const sessionHash = checkpointNamespace(sessionId);
  const refPrefix = historyRefPrefix(sessionHash);
  const latest = parseWorktreeHistory(value, refPrefix);
  if (!latest || latest.repository.commonDir !== repository.commonDir) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== HISTORY_SCHEMA_CURRENT || candidate.sessionHash !== sessionHash)
    return null;
  const others = Array.isArray(candidate.otherWorktrees) ? candidate.otherWorktrees : [];
  const worktrees = [
    latest,
    ...others.flatMap((entry) => parseWorktreeHistory(entry, refPrefix) ?? []),
  ];
  const own = worktrees.find((entry) => sameRepository(entry.repository, repository));
  const otherWorktrees = worktrees
    .filter((entry) => entry !== own && entry.currentIndex >= 0)
    .map((entry) => ({
      ...entry,
      checkpoints: entry.checkpoints.slice(0, entry.currentIndex + 1),
    }));
  const lastAccessedAt =
    typeof candidate.lastAccessedAt === "string" ? candidate.lastAccessedAt : undefined;
  return {
    schemaVersion: HISTORY_SCHEMA_CURRENT,
    sessionHash,
    repository,
    checkpoints: own?.checkpoints ?? [],
    currentIndex: own?.currentIndex ?? -1,
    lastAccessedAt,
    ...(otherWorktrees.length > 0 && { otherWorktrees }),
  };
}
