import { logFailure } from "../infra/debug-log.js";
import { createGitRunner } from "../infra/git-runner.js";
import { ensurePrivateGitRepository, refusedPrivateWorkspace } from "./private-store.js";
import type {
  CwdGitRunnerFactory,
  DiscoveredRepository,
  GitRepository,
  GitRunner,
} from "../types.js";
import { canonicalCwd, storeRootDirectory } from "../infra/paths.js";
import { ensureGitSnapshotStore, snapshotRunnerEnv } from "./git-store.js";
import { resolveRepository } from "./discovery.js";

type SessionOnlyReason =
  | "git_unavailable"
  | "repository_unresolvable"
  | "private_repository_unavailable"
  | "store_unavailable"
  | "unsafe_workspace";

export type FileBackend =
  | { kind: "git"; repository: GitRepository; git: GitRunner }
  | { kind: "session"; reason: SessionOnlyReason };

export function defaultGitRunnerFactory(cwd: string, env?: Record<string, string>): GitRunner {
  return createGitRunner(cwd, { env });
}

/** One workspace's snapshot store: `ready` resolves true once setup filled in
 *  the repository and its store-bound runner, false when setup failed; such an
 *  entry is dropped, so the next resolution tries again. Keyed by canonical
 *  cwd (private) or worktree (git mode). */
export type PrivateRepoEntry = {
  repository?: GitRepository;
  git?: GitRunner;
  ready: Promise<boolean>;
};

type OpenedStore = { repository: GitRepository; git: GitRunner };

/** The entry of a store that `open` sets up; `open` gives null when it cannot. */
function startStore(open: () => Promise<OpenedStore | null>): PrivateRepoEntry {
  const entry: PrivateRepoEntry = { ready: Promise.resolve(false) };
  entry.ready = (async (): Promise<boolean> => {
    try {
      const opened = await open();
      if (!opened) return false;
      entry.repository = opened.repository;
      entry.git = opened.git;
      return true;
    } catch (error) {
      logFailure("store-setup-failed", error);
      return false;
    }
  })();
  return entry;
}

/** The backend of `entry`, cached under `key`; null when its setup failed.
 *  Then it is dropped, so the next resolution tries again (a launch racing this
 *  one for the store, or a store directory fixed meanwhile). */
async function storeBackend(
  privateRepositories: Map<string, PrivateRepoEntry>,
  key: string,
  entry: PrivateRepoEntry,
): Promise<FileBackend | null> {
  if ((await entry.ready) && entry.repository && entry.git) {
    return { kind: "git", repository: entry.repository, git: entry.git };
  }
  if (privateRepositories.get(key) === entry) privateRepositories.delete(key);
  return null;
}

async function openPrivateStore(
  canonical: string,
  gitRunnerFactory: CwdGitRunnerFactory,
): Promise<OpenedStore | null> {
  const repository = await ensurePrivateGitRepository(
    gitRunnerFactory,
    canonical,
    storeRootDirectory(),
  );
  return (
    repository && { repository, git: gitRunnerFactory(canonical, { GIT_DIR: repository.gitDir }) }
  );
}

/** Git mode: binds the worktree to its snapshot store. */
async function openGitStore(
  found: DiscoveredRepository,
  gitRunnerFactory: CwdGitRunnerFactory,
): Promise<OpenedStore | null> {
  const storeDir = await ensureGitSnapshotStore(gitRunnerFactory, found, storeRootDirectory());
  if (!storeDir) return null;
  const repository: GitRepository = { ...found, storeDir };
  // Rooted at the worktree, not at `cwd`: `git apply` silently ignores
  // patched paths outside its working directory, so a session started in
  // a subdirectory would restore only that subtree and still report
  // success. (`diff.relative=true` truncates the patch the same way.)
  return { repository, git: gitRunnerFactory(found.worktree, snapshotRunnerEnv(repository)) };
}

export async function resolveBackend(
  cwd: string,
  privateRepositories: Map<string, PrivateRepoEntry> = new Map(),
  gitRunnerFactory: CwdGitRunnerFactory = defaultGitRunnerFactory,
): Promise<FileBackend> {
  const git = gitRunnerFactory(cwd);
  const resolved = await resolveRepository(git);
  if ("repository" in resolved) {
    const found = resolved.repository;
    // Keyed by `repository.worktree`, not `repository.commonDir`: linked
    // worktrees of the same repository share commonDir (and its store), so
    // keying by commonDir would make the second worktree reuse the first's
    // runner and run git operations in the wrong directory.
    let entry = privateRepositories.get(found.worktree);
    if (!entry || !(await entry.ready) || entry.repository?.gitDir !== found.gitDir) {
      entry = startStore(() => openGitStore(found, gitRunnerFactory));
      privateRepositories.set(found.worktree, entry);
    }
    const backend = await storeBackend(privateRepositories, found.worktree, entry);
    return backend ?? { kind: "session", reason: "store_unavailable" };
  }
  if (resolved.reason !== "not_repository") return { kind: "session", reason: resolved.reason };
  // Checked before any store exists: a refused workspace never gets one.
  const canonical = canonicalCwd(cwd);
  if (refusedPrivateWorkspace(canonical)) return { kind: "session", reason: "unsafe_workspace" };
  let entry = privateRepositories.get(canonical);
  if (!entry) {
    entry = startStore(() => openPrivateStore(canonical, gitRunnerFactory));
    privateRepositories.set(canonical, entry);
  }
  const backend = await storeBackend(privateRepositories, canonical, entry);
  return backend ?? { kind: "session", reason: "private_repository_unavailable" };
}
