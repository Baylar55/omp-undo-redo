import { rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  CwdGitRunnerFactory,
  DiscoveredRepository,
  GitRepository,
  GitRunner,
} from "../types.js";
import { pathInside, runtimeRootDirectory, storeRootDirectory } from "../infra/paths.js";
import { withRetry } from "../infra/async.js";
import { HELD_OPEN_RETRY, heldOpen } from "../infra/fs.js";
import { invoke } from "../infra/git-runner.js";
import { debugLog, logFailure } from "../infra/debug-log.js";
import {
  privateRepositoryPath,
  ensureReposDirectory,
  setUpStore,
  applyConfig,
  ensureStoreHooksPath,
  ensureStoreStamps,
  storeHooksConfig,
  storeStampConfig,
  storeInitArgs,
  STORE_INIT_ENV,
  readStoreConfig,
  storeHasRefs,
} from "./setup.js";

/** Config key naming the repository a Git-mode store belongs to (its
 *  `commonDir`); eviction treats the store as abandoned once that path is gone. */
export const GIT_STORE_SOURCE_KEY = "omp-undo-redo.commondir";

/** Ensures the bare snapshot store for a Git repository:
 *  `<storeRoot>/repos/<sha256(commonDir)>.git`, shared by linked worktrees the
 *  way their `.git` is. Snapshot commands still run against the user's
 *  repository (its HEAD, config, ignore and attribute rules) with
 *  `GIT_OBJECT_DIRECTORY` pointed here, so new objects land in the store,
 *  and `GIT_ALTERNATE_OBJECT_DIRECTORIES` pointed at the user's objects,
 *  which are borrowed rather than copied (see `snapshotRunnerEnv`). No
 *  `objects/info/alternates` file: a command run without that env sees only
 *  the store's own objects, which is how capture finds what it must copy.
 *  Refs are written with `GIT_DIR` set to the store. A store whose setup was
 *  abandoned is redone (see `setupState`); one that cannot be is used as
 *  found. Returns the store path, or null when a new one cannot be created. */
export async function ensureGitSnapshotStore(
  gitRunnerFactory: CwdGitRunnerFactory,
  repository: DiscoveredRepository,
  storeRoot: string,
): Promise<string | null> {
  const storeDir = privateRepositoryPath(storeRoot, repository.commonDir);
  const storeGit = gitRunnerFactory(repository.worktree, { GIT_DIR: storeDir });
  // Objects written against the user's repository use its hash, so the store
  // must too or its refs could not name them. Exit 1 is "not set", which is
  // SHA-1; any other failure is "cannot tell" (null) and never picks one.
  const repositoryFormat = async (): Promise<string | null> => {
    const format = await gitRunnerFactory(repository.worktree, {
      GIT_DIR: repository.commonDir,
    })(["config", "--get", "extensions.objectformat"]);
    if (format.error) return null;
    if (format.code === 1) return "sha1";
    return (format.code === 0 && format.stdout.trim()) || null;
  };
  try {
    await ensureReposDirectory(dirname(storeDir), storeRoot);
    // Earlier versions gave a SHA-1 repository a SHA-256 store under a sha256
    // `init.defaultObjectFormat`/`GIT_DEFAULT_HASH`. No ref could ever be
    // written to it, so it is renamed aside as eviction trash (reaped after
    // 7 days) and set up again. Only a store declaring a non-SHA-1 format is
    // checked: no version made a SHA-1 store for a SHA-256 repository while
    // it could read the repository's format, and a failed read now stops setup.
    const storeFormat = (await readStoreConfig(storeDir))?.get("extensions.objectformat");
    if (storeFormat && storeFormat !== "sha1") {
      const expected = await repositoryFormat();
      if (expected && expected !== storeFormat) {
        // Unreadable refs count as refs: never move a store on a guess.
        const hasRefs = await storeHasRefs(storeDir).catch(() => null);
        let outcome = hasRefs === null ? "refs-unreadable" : "has-refs";
        let attempts = 0;
        if (hasRefs === false) {
          // Each try first re-reads the store, which a concurrent launch may
          // have replaced; tries repeat while Windows refuses the read or the
          // rename (a scanner holding a file of the store).
          outcome = await withRetry(
            async () => {
              attempts += 1;
              const config = await readStoreConfig(storeDir);
              if (config === null) {
                throw Object.assign(new Error("store config"), { code: "config-unreadable" });
              }
              if (config.get("extensions.objectformat") !== storeFormat) return "replaced";
              await rename(storeDir, `${storeDir}.evicted-${Date.now()}`);
              return "moved";
            },
            HELD_OPEN_RETRY,
            (error) => heldOpen(error) || error.code === "config-unreadable",
          ).catch((error: NodeJS.ErrnoException) => error.code ?? "rename-failed");
        }
        debugLog({
          event: "store-format-repair",
          storeDir,
          storeFormat,
          expected,
          outcome,
          attempts,
        });
      }
    }
    const ready = await setUpStore(
      storeDir,
      async () => {
        // The env pins the hash over the user's `init.defaultObjectFormat`
        // and `GIT_DEFAULT_HASH`; git before 2.29 ignores it and only knows SHA-1.
        const objectFormat = await repositoryFormat();
        if (!objectFormat) return false;
        const init = await storeGit(storeInitArgs(storeDir, "--bare"), {
          env: { ...STORE_INIT_ENV, GIT_DEFAULT_HASH: objectFormat },
        });
        return init.code === 0;
      },
      async () =>
        applyConfig(storeGit, [
          ["core.sharedRepository", "0600"],
          // Only the extension's own git reads these refs, so paths past
          // MAX_PATH cannot hide them from anyone's gc.
          ["core.longpaths", "true"],
          storeHooksConfig(storeDir),
          ...(await storeStampConfig(repository.commonDir)),
          // Last: `setupFinished` reads it as proof the rest ran.
          [GIT_STORE_SOURCE_KEY, repository.commonDir],
        ]),
      // Stores set up by earlier versions run hooks and name no machine or
      // volume until these are set.
      async () => {
        await ensureStoreHooksPath(storeGit, storeDir);
        await ensureStoreStamps(storeGit, storeDir, repository.commonDir);
      },
    );
    return ready ? storeDir : null;
  } catch (error) {
    logFailure("store-setup-failed", error);
    return null;
  }
}

/** A Git-mode store borrows the user's objects instead of copying them. */
export function borrowsObjects(repository: GitRepository): boolean {
  return repository.storeDir !== repository.gitDir;
}

/** The extension's own directories inside `repository`'s worktree
 *  (`/`-separated): the store root, the `repos/` dir holding every store, and
 *  the runtime root, each from where it is written. A home directory that is a
 *  Git repository, or `OMP_UNDO_REDO_STORE_DIR`/`OMP_UNDO_REDO_RUNTIME_DIR` set
 *  inside one, puts them there: snapshots must leave them out and restores
 *  leave them alone, or each snapshot captures the store's own objects and an
 *  undo deletes the ones its target still needs. `repos/` covers a store root
 *  that is the worktree itself (`OMP_UNDO_REDO_RUNTIME_DIR=<repo>/runtime`),
 *  which no path inside it can name. Nested entries are harmless: every
 *  consumer takes their union.
 *  shortcut: a runtime root that is the worktree itself stays captured (its
 *  `<pid>/` dirs have no fixed name); exclude those by pattern if it is ever seen.
 *  Memoized per repository object: it costs several blocking `realpathSync`
 *  calls, and capture and restore ask on every turn. */
export function ownedPathsInWorktree(repository: GitRepository): readonly string[] {
  let owned = ownedPathsCache.get(repository);
  if (!owned) {
    owned = [storeRootDirectory(), dirname(repository.storeDir), runtimeRootDirectory()]
      .map((path) => pathInside(repository.worktree, path))
      .filter((path) => path !== null);
    ownedPathsCache.set(repository, owned);
  }
  return owned;
}

const ownedPathsCache = new WeakMap<GitRepository, readonly string[]>();

/** The user's objects as a `GIT_ALTERNATE_OBJECT_DIRECTORIES` entry. Git
 *  splits that variable on `;` (Windows) or `:` (POSIX) unless the entry is a
 *  C-style quoted string, so a path holding the separator must be quoted. */
function userObjects(repository: GitRepository): string {
  const path = join(repository.commonDir, "objects");
  return `"${path.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
}

/** Env binding a runner to `repository`'s snapshot store. Private-Git runs
 *  every command inside the private repo; Git mode keeps the user's
 *  repository (HEAD, config, ignore rules), writes objects to the store and
 *  reads the user's through `GIT_ALTERNATE_OBJECT_DIRECTORIES`, so snapshot
 *  objects never enter the user's object store. Clean filters still run in
 *  the user's repository: Git LFS writes to its LFS storage (README). */
export function snapshotRunnerEnv(repository: GitRepository): Record<string, string> {
  return borrowsObjects(repository)
    ? {
        GIT_OBJECT_DIRECTORY: join(repository.storeDir, "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: userObjects(repository),
      }
    : { GIT_DIR: repository.storeDir };
}

/** Inverse of `snapshotRunnerEnv`: the store `git` is bound to, if any. */
function boundStore(git: GitRunner): string | undefined {
  const objects = git.env?.GIT_OBJECT_DIRECTORY;
  return objects ? dirname(objects) : git.env?.GIT_DIR;
}

const partialClones = new WeakMap<GitRunner, Promise<boolean>>();

/** Whether `git` runs in a partial clone, where a command downloads the
 *  objects it finds missing: with a sparse checkout, every file outside it.
 *  Git before 2.24 marked one only by `extensions.partialClone`. Memoized per
 *  runner: every turn asks. */
export function isPartialClone(git: GitRunner): Promise<boolean> {
  let partial = partialClones.get(git);
  if (!partial) {
    const keys = "^(extensions\\.partialclone|remote\\..*\\.promisor)$";
    partial = invoke(git, ["config", "--get-regexp", keys]).then((found) => {
      if (found.error) partialClones.delete(git);
      return found.code === 0;
    });
    partialClones.set(git, partial);
  }
  return partial;
}

/** Env that runs a command of `git` in its store, which has no remote: objects
 *  a partial clone misses stay missing there instead of being fetched. */
export function inStore(git: GitRunner): Record<string, string> {
  const store = boundStore(git);
  return store ? { GIT_DIR: store } : {};
}

/** Those of `ids` git cannot read under `env`, which must bind it to a store
 *  (see `inStore`); null when git fails. */
export async function missingObjects(
  git: GitRunner,
  ids: readonly string[],
  env: Record<string, string>,
): Promise<string[] | null> {
  const found = await invoke(git, ["cat-file", "--batch-check=%(objectname)"], {
    env,
    stdin: `${ids.join("\n")}\n`,
  });
  if (found.code !== 0) return null;
  return found.stdout
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.slice(0, line.indexOf(" ")));
}

/** `read-tree` into `env`'s index; false on failure. Git before 2.39 looks up
 *  every file of the tree, which in a partial clone downloads them all, so
 *  there it runs in the store. That fails when a tree itself is missing
 *  (`--filter=tree:0`): only then may the repository fetch. */
export async function readTree(
  git: GitRunner,
  tree: string,
  env: Record<string, string>,
): Promise<boolean> {
  const envs = (await isPartialClone(git)) ? [{ ...env, ...inStore(git) }, env] : [env];
  for (const attempt of envs) {
    const read = await invoke(git, ["read-tree", tree], { env: attempt });
    if (read.code === 0 && !read.error) return true;
  }
  return false;
}

/** `write-tree` of `env`'s index; null on failure. In a partial clone it would
 *  download every file outside a sparse checkout, so there `mayMiss` lets
 *  objects be missing: only for an index whose entries come from a commit. */
export async function writeTree(
  git: GitRunner,
  env: Record<string, string>,
  mayMiss: boolean,
): Promise<string | null> {
  const missingOk = mayMiss && (await isPartialClone(git)) ? ["--missing-ok"] : [];
  const tree = await invoke(git, ["write-tree", ...missingOk], { env });
  return (tree.code === 0 && tree.stdout.trim()) || null;
}

/** Env for commands run inside the store: snapshot refs, and its `gc`,
 *  which must read the objects a Git-mode store borrows. */
export function storeEnv(repository: GitRepository): Record<string, string> {
  return borrowsObjects(repository)
    ? { GIT_DIR: repository.storeDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: userObjects(repository) }
    : { GIT_DIR: repository.storeDir };
}
