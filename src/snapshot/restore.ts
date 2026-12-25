import { randomUUID } from "node:crypto";
import { chmod, constants, copyFile, lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GitRunner } from "../types.js";
import { withRetry } from "../infra/async.js";
import { HELD_OPEN_RETRY, heldOpen, renameWithRetry } from "../infra/fs.js";
import { invoke, outputLines } from "../infra/git-runner.js";
import { debugLog } from "../infra/debug-log.js";
import { readTree } from "../store/git-store.js";
import { autocrlfSetting, autocrlfOffConfig } from "./markers.js";
import {
  pathsOutsideSnapshots,
  RESTORE_TIMEOUT_MS,
  shieldIgnoredPaths,
  nestedRepositoryPins,
  pinnedTree,
  treeChanges,
  isApplied,
  applyCheckPaths,
  misplacedHunkPaths,
  pathsBeyondLinks,
} from "./restore-scope.js";
import type { TreeChange } from "./restore-scope.js";

/** `nestedRepositories` (with the files the turn moved out of one) and
 *  `unreadableFiles`: paths whose contents the restore could not touch,
 *  relative to the worktree root (see `pathsOutsideSnapshots`).
 *  `restoredFiles`: every path the restore wrote, created or deleted, relative
 *  to the worktree root. The snapshots cover the whole worktree, so this
 *  includes edits made during the turn by anyone else (an editor, another
 *  process), not only the agent's.
 *  `conflictedFiles`: the paths `git apply --check` refused or would have
 *  patched in the wrong place (see `misplacedHunkPaths`), relative to the
 *  worktree root; empty when its output named none. `linkedFiles`: the paths
 *  the restore would reach through a symlink or junction in the worktree
 *  (see `pathsBeyondLinks`); nothing was written. */
export type CheckpointApplyResult =
  | {
      status: "applied";
      nestedRepositories: string[];
      unreadableFiles: string[];
      restoredFiles: string[];
    }
  | { status: "conflict"; conflictedFiles: string[] }
  | { status: "linked"; linkedFiles: string[] }
  /** `interrupted`: `git apply` wrote, and the worktree is not back where
   *  `sourceHash` applies: files may sit between the snapshots. `savedEdits`:
   *  see `ManualRestore`. */
  | { status: "failed"; interrupted?: true; savedEdits?: string };

/** Restores `targetHash`'s content over a worktree that currently matches
 *  `sourceHash`, via a patch instead of a checkout so the index is untouched.
 *  Nested repositories and unreadable files are outside the snapshots: the
 *  patch leaves them as they are, and an `applied` result lists them so the
 *  caller never reports their contents as restored. Worktree files are read
 *  and written the way the snapshots were captured: with `core.autocrlf` off
 *  (`autocrlfOffConfig`), or through it for snapshots of earlier versions.
 *  `checkOnly` stops after `git apply --check`: `applied` then means the
 *  restore would apply to the worktree as it is, and nothing was written.
 *  `ownedPaths`: the extension's directories inside the worktree
 *  (`ownedPathsInWorktree`); their paths keep their `sourceHash` state, so a
 *  snapshot taken before they were left out can never rewrite the store. */
export async function applyCheckpoint(
  git: GitRunner,
  sourceHash: string,
  targetHash: string,
  checkOnly = false,
  ownedPaths: readonly string[] = [],
): Promise<CheckpointApplyResult> {
  // Read first: failing after the patch landed would misreport a restore.
  const outside = await pathsOutsideSnapshots(git, sourceHash, targetHash, ownedPaths);
  if (!outside) return { status: "failed" };
  const { nestedRepositories, movedOutFiles, filePins, keptPins } = outside;
  // A folder keeps its trailing "/", so the report tells it from a file.
  const unreadableFiles = [...outside.unreadableFiles, ...outside.unreadableDirectories].sort();
  let config: string[] = [];
  if (outside.autocrlfOff) {
    const setting = await autocrlfSetting(git);
    if (!setting) return { status: "failed" };
    config = autocrlfOffConfig(setting);
  }
  const applied = await applyPatch(
    git,
    sourceHash,
    targetHash,
    [...filePins, ...keptPins],
    nestedRepositories,
    ownedPaths,
    config,
    checkOnly,
  );
  if (applied === "failed") return { status: "failed" };
  if ("interrupted" in applied) return { status: "failed", ...applied };
  if ("conflictedFiles" in applied) return { status: "conflict", ...applied };
  if ("linkedFiles" in applied) return { status: "linked", ...applied };
  return {
    status: "applied",
    nestedRepositories: [...nestedRepositories, ...movedOutFiles].sort(),
    unreadableFiles,
    ...applied,
  };
}

/** `git apply` without an index first deletes every path it modifies, then
 *  writes them back, so a failed write (locked file, full disk, killed child)
 *  leaves paths missing and the rest at target content. Undoes exactly what
 *  apply did, from `sourceHash` through a scratch index: paths it removed,
 *  paths it wrote (content equals the target blob), paths it left empty (a
 *  failed smudge filter) and paths it created (content equals the target
 *  blob). `changes` leaves out the files the user had edited, which
 *  `sourceHash` does not hold (see `restoreEditedFiles`). A path still holding
 *  other content is left alone: overwriting it would destroy an edit saved
 *  since; a file created at an added path after `apply --check` makes apply
 *  fail before writing anything, and deleting it would destroy that file.
 *  The hash and the checkout run with apply's `config`, so they convert
 *  exactly as apply did (clean filters, CRLF under `core.autocrlf` for
 *  snapshots of earlier versions) while tree blobs hold the cleaned form.
 *  Best effort: gitlinks are never touched by apply; symlinks, typechanges
 *  and a directory sitting where a deleted file was are left as found, as is
 *  an added file apply wrote partially or left empty. The hash-then-checkout
 *  window cannot be locked, so an edit landing inside it is overwritten. */
async function rollbackPartialApply(
  git: GitRunner,
  worktree: string,
  sourceHash: string,
  changes: readonly TreeChange[],
  directory: string,
  config: readonly string[],
): Promise<void> {
  const timeoutMs = RESTORE_TIMEOUT_MS;
  const restore: string[] = [];
  const remove: string[] = [];
  const written = new Map<string, string>();
  const added = new Set<string>();
  // Deleted paths found on disk: on a case-insensitive file system possibly
  // only through an added case twin (see `caseTwinCreations`) that the
  // removal below takes away, leaving the source's file missing.
  const deleted: string[] = [];
  for (const { path, targetSha, status } of changes.filter(isApplied)) {
    const present = await lstat(join(worktree, path)).catch(() => null);
    if (status === "A") {
      // Apply writes nothing when an added path already exists, so a file
      // there is apply's only if it holds the target blob. Anything else,
      // even an empty file (a failed smudge, as below, or a user's lock or
      // marker file), may have been created after `apply --check`: kept.
      if (present?.isFile()) {
        written.set(path, targetSha);
        added.add(path);
      }
    } else if (!present) {
      restore.push(path);
    } else if (status !== "D" && present.isFile() && present.size === 0) {
      // Apply creates a file before converting its content, so a failed
      // smudge filter (Git LFS missing an object) leaves it empty. `apply
      // --check` proved the path held its hunks' preimage, so an empty file
      // is apply's write or an empty source: restoring the source is safe.
      restore.push(path);
    } else if (status !== "D" && present.isFile()) {
      written.set(path, targetSha);
    } else if (status === "D") {
      deleted.push(path);
    }
  }
  for (const path of (await pathsHoldingBlobs(git, written, config)) ?? []) {
    (added.has(path) ? remove : restore).push(path);
  }
  for (const path of remove) {
    await rm(join(worktree, path), { force: true }).catch(() => undefined);
  }
  if (remove.length > 0) {
    for (const path of deleted) {
      if (!(await lstat(join(worktree, path)).catch(() => null))) restore.push(path);
    }
  }
  if (restore.length === 0) return;

  const env: Record<string, string> = { GIT_INDEX_FILE: join(directory, "rollback-index") };
  if (git.env?.GIT_DIR) env.GIT_WORK_TREE = worktree;
  if (!(await readTree(git, sourceHash, env))) return;
  await invoke(git, [...config, "checkout-index", "-f", "-z", "--stdin"], {
    env,
    stdin: restore.map((path) => `${path}\0`).join(""),
    timeoutMs,
  });
}

/** Copies each file of `changes` that holds edits of the user's own on top of
 *  `sourceHash` to its path under `directory`, and returns those paths: a
 *  failed `git apply` can leave them deleted, and no snapshot has the edits.
 *  Only a file modified in place can be edited and still pass `apply --check`.
 *  `exact`: see `exactRestorePaths`; null copies every modified file. Throws
 *  when a copy fails. */
async function copyEditedFiles(
  worktree: string,
  changes: readonly TreeChange[],
  exact: readonly string[] | null,
  directory: string,
): Promise<string[]> {
  const unedited = new Set(exact);
  const edited: string[] = [];
  for (const { sourceMode, targetMode, path } of changes) {
    if (!sourceMode.startsWith("100") || !targetMode.startsWith("100")) continue;
    if (unedited.has(path)) continue;
    const copy = join(directory, path);
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    try {
      await copyFile(join(worktree, path), copy, constants.COPYFILE_EXCL);
      edited.push(path);
    } catch (error) {
      // Deleted since the check, so apply stops at its own; or a name that is
      // not UTF-8, which only git can open.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return edited;
}

/** Puts the `edited` files back as their copies under `directory` hold them
 *  after a failed `git apply`. A missing or empty one is copied back. One
 *  apply wrote holds the target's hunks among the user's edits: the reverse
 *  patch takes them out, and refuses a file the user saved over instead.
 *  Returns false when a file still differs from its copy. */
async function restoreEditedFiles(
  git: GitRunner,
  worktree: string,
  edited: readonly string[],
  directory: string,
  patchPath: string,
  applyArgs: readonly string[],
): Promise<boolean> {
  // Line endings aside: git writes the ones the attributes ask for.
  const text = async (path: string) => (await readFile(path, "latin1")).replaceAll("\r\n", "\n");
  let restored = true;
  for (const path of edited) {
    const file = join(worktree, path);
    const copy = join(directory, path);
    const isBack = async () => {
      const present = await lstat(file).catch(() => null);
      if (present && !present.isFile()) return false;
      if (present && present.size > 0) return (await text(file)) === (await text(copy));
      // Apply also removes a folder its deletions emptied.
      await mkdir(dirname(file), { recursive: true });
      await withRetry(() => copyFile(copy, file), HELD_OPEN_RETRY, heldOpen);
      return true;
    };
    try {
      if (await isBack()) continue;
      const include = `--include=${path.replace(/[\\*?[]/g, "\\$&")}`;
      await invoke(git, [...applyArgs, "-R", include, patchPath], {
        timeoutMs: RESTORE_TIMEOUT_MS,
      });
      if (await isBack()) continue;
    } catch (error) {
      debugLog({ event: "restore-edited-file-failed", path, error: String(error) });
    }
    restored = false;
  }
  return restored;
}

/** The permissions of each file of `changes` on disk, by path. Git writes
 *  every file it restores anew, with the default ones, and records only the
 *  executable bit: a private key would come back readable by other users. */
async function filePermissions(
  worktree: string,
  changes: readonly TreeChange[],
): Promise<Map<string, number>> {
  const permissions = new Map<string, number>();
  await Promise.all(
    changes.map(async ({ path }) => {
      const stats = await lstat(join(worktree, path)).catch(() => null);
      if (stats?.isFile()) permissions.set(path, stats.mode & 0o777);
    }),
  );
  return permissions;
}

/** Gives the files of `changes` their `permissions` back, once the restore
 *  wrote (`applied`: with the executable bit the restore changed) or was rolled
 *  back. Best effort, and never through a symlink now in a file's place.
 *  shortcut: until then other users can read the file for an instant; closing
 *  that gap takes a umask of its own for the git child. */
async function restorePermissions(
  worktree: string,
  changes: readonly TreeChange[],
  permissions: ReadonlyMap<string, number>,
  applied: boolean,
): Promise<void> {
  await Promise.all(
    changes.map(async ({ path, sourceMode, targetMode }) => {
      let mode = permissions.get(path);
      if (mode === undefined) return;
      if (applied && sourceMode === "100644" && targetMode === "100755")
        mode |= (mode & 0o444) >> 2;
      if (applied && sourceMode === "100755" && targetMode === "100644") mode &= ~0o111;
      const file = join(worktree, path);
      const stats = await lstat(file).catch(() => null);
      if (!stats?.isFile() || (stats.mode & 0o777) === mode) return;
      await chmod(file, mode).catch((error: unknown) =>
        debugLog({ event: "restore-permissions-failed", path, error: String(error) }),
      );
    }),
  );
}

/** Paths of `expected` whose worktree file, hashed under `config` and the
 *  attributes on disk, is the blob `expected` maps it to; null when git
 *  fails. */
async function pathsHoldingBlobs(
  git: GitRunner,
  expected: ReadonlyMap<string, string>,
  config: readonly string[],
): Promise<string[] | null> {
  const paths = [...expected.keys()];
  if (paths.length === 0) return [];
  // C-quote every line: git unquotes a line starting with `"` and dies on
  // the whole batch if that fails, and a raw newline would split a path.
  const quoted = paths.map(
    (path) => `"${path.replace(/[\\"\n]/g, (c) => (c === "\n" ? "\\n" : `\\${c}`))}"`,
  );
  const hashed = await invoke(git, [...config, "hash-object", "--stdin-paths"], {
    stdin: `${quoted.join("\n")}\n`,
    timeoutMs: RESTORE_TIMEOUT_MS,
  });
  if (hashed.code !== 0 || hashed.error) return null;
  const ids = hashed.stdout.split("\n");
  return paths.filter((path, index) => ids[index] === expected.get(path));
}

/** A `.gitattributes` at any depth, in any case (the case-insensitive file
 *  systems of Windows and macOS serve it to git under any). */
const ATTRIBUTES_FILE = /(?:^|\/)\.gitattributes$/i;

/** Regular files of `targetHash` that `git apply` writes as exactly their
 *  `targetHash` blob: created ones (`apply --check` proved the path free) and
 *  modified ones whose worktree file still hashes to the `sourceHash` blob.
 *  A drifted file gets the hunks merged into the user's edits instead, which
 *  a checkout of the target would destroy. Run before apply, so the hash
 *  reads under the attributes on disk, as apply does. Null when git fails. */
async function exactRestorePaths(
  git: GitRunner,
  changes: readonly TreeChange[],
  config: readonly string[],
): Promise<string[] | null> {
  const exact: string[] = [];
  const modified = new Map<string, string>();
  for (const { sourceMode, targetMode, sourceSha, path } of changes) {
    if (!targetMode.startsWith("100") || sourceMode === "160000") continue;
    if (sourceMode.startsWith("100")) modified.set(path, sourceSha);
    else exact.push(path);
  }
  const unchanged = await pathsHoldingBlobs(git, modified, config);
  return unchanged && [...exact, ...unchanged];
}

/** Paths `targetHash` adds over `sourceHash` that, in `worktree`, are the
 *  same file as another path the restore changes: on a case-insensitive file
 *  system, the old name of a case-only rename. Comparing the files, not
 *  `core.ignorecase`, leaves a case-sensitive one (or a file the user put
 *  at the new name) to `git apply`'s own check. */
async function caseTwinCreations(
  worktree: string,
  changes: readonly TreeChange[],
): Promise<string[]> {
  const byCase = new Map<string, string[]>();
  const added: string[] = [];
  for (const { path, status } of changes) {
    if (status === "A") added.push(path);
    const key = path.toLowerCase();
    byCase.set(key, [...(byCase.get(key) ?? []), path]);
  }
  // An inode of 0 (some network file systems) identifies nothing.
  const identity = (path: string) =>
    lstat(join(worktree, path), { bigint: true }).then(
      (stats) => (stats.ino === 0n ? null : `${stats.dev}:${stats.ino}`),
      () => null,
    );
  const twins: string[] = [];
  for (const path of added) {
    const others = byCase.get(path.toLowerCase())!.filter((other) => other !== path);
    if (others.length === 0) continue;
    const file = await identity(path);
    if (!file) continue;
    for (const other of others) {
      if ((await identity(other)) === file) {
        twins.push(path);
        break;
      }
    }
  }
  return twins;
}

/** Every flag pins the plumbing contract against the user's own
 *  configuration, each of which otherwise kills restoration outright on that
 *  machine: `diff.noprefix`/`diff.srcPrefix`/`diff.dstPrefix` produce a patch
 *  `git apply -p1` cannot resolve; `color.diff=always` prefixes it with ANSI
 *  escapes ("No valid patches in input"); `diff.external` and textconv
 *  filters replace it with another program's output; `diff.submodule=log`
 *  replaces a gitlink hunk with a commit listing, which invalidates the whole
 *  patch; `diff.context=0` yields hunks `git apply` refuses without
 *  `--unidiff-zero`; `apply.whitespace=error` rejects content git itself
 *  snapshotted; `apply.ignoreWhitespace=change` lets a hunk match lines the
 *  user re-indented and silently writes the old whitespace back over them.
 *  `config`: `-c` args for every command that reads or writes
 *  worktree files (see `applyCheckpoint`). `pins`: `--index-info -z` entries
 *  applied over `targetHash`, as are those of `nestedRepositoryPins`. */
async function applyPatch(
  git: GitRunner,
  sourceHash: string,
  targetHash: string,
  pins: readonly string[],
  nestedRepositories: readonly string[],
  ownedPaths: readonly string[],
  config: readonly string[],
  checkOnly: boolean,
): Promise<
  | { restoredFiles: string[] }
  | { conflictedFiles: string[] }
  | { linkedFiles: string[] }
  | { interrupted: true; savedEdits?: string }
  | "failed"
> {
  let tempDirectory: string | null = null;
  try {
    tempDirectory = await mkdtemp(join(tmpdir(), "omp-undo-redo-patch-"));
    const patchPath = join(tempDirectory, "checkpoint.patch");
    const restore = { timeoutMs: RESTORE_TIMEOUT_MS };
    const targetChanges = await treeChanges(git, sourceHash, targetHash);
    if (!targetChanges) return "failed";
    const ignoredPins = await shieldIgnoredPaths(
      git,
      sourceHash,
      targetHash,
      targetChanges,
      tempDirectory,
    );
    if (!ignoredPins) return "failed";
    const nestedPins = nestedRepositoryPins(targetChanges, nestedRepositories);
    if (!nestedPins) return "failed";
    const effectiveTarget = await pinnedTree(
      git,
      targetHash,
      [...ignoredPins, ...pins, ...nestedPins],
      tempDirectory,
    );
    if (!effectiveTarget) return "failed";
    // `-c` rather than `--no-relative`, which git before 2.28 rejects; older
    // git has no `diff.relative` and ignores the unknown key.
    const diffArgs = [
      "-c",
      "diff.relative=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      // Per-path, as every other restore step: a rename section moves the
      // user's edit to the old name instead of `apply --check` refusing it.
      "--no-renames",
      "--submodule=short",
      "-U3",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--exit-code",
      "--binary",
    ];
    const diff = await invoke(
      git,
      [...diffArgs, `--output=${patchPath}`, sourceHash, effectiveTarget],
      restore,
    );
    // A killed or unspawnable child also exits 1, which is `--exit-code`'s
    // "there were differences": without this the truncated patch `--output`
    // already wrote would be applied and reported as a complete restore.
    if (diff.error) return "failed";
    if (diff.code === 0) return { restoredFiles: [] };
    if (diff.code !== 1) return "failed";
    // Listed before applying: failing after the patch landed would misreport.
    // Without pins the target is unchanged and already listed.
    const changes =
      effectiveTarget === targetHash
        ? targetChanges
        : await treeChanges(git, sourceHash, effectiveTarget);
    if (!changes) return "failed";
    const restoredFiles = changes.filter(isApplied).map((change) => change.path);
    // Before `--check` too: recovery's check-only probe must not call such a
    // restore applicable. A runner from a host's `gitRunnerFactory` may carry
    // no cwd: git then names the worktree. A scan of the disk as it is now: a
    // link created between here and `git apply` is not caught (git's own
    // guard still covers real symlinks).
    let worktree = git.cwd;
    if (!worktree) {
      const top = await invoke(git, ["rev-parse", "--show-toplevel"]);
      worktree = top.code === 0 && !top.error ? outputLines(top.stdout)[0] : "";
      if (!worktree) return "failed";
    }
    const removedLinks = new Set(
      changes
        .filter((change) => change.sourceMode === "120000" && change.targetMode !== "120000")
        .map((change) => change.path),
    );
    const linked = await pathsBeyondLinks(worktree, restoredFiles, removedLinks);
    if (linked.length > 0) return { linkedFiles: linked };
    // A case-insensitive file system serves a case-only rename's old file
    // under the new name, so `git apply` (which checks every created path
    // before deleting anything) reports it as "already exists". Those
    // creations go to a second patch applied once the first has deleted the
    // old file; checking only the first is complete: the created path is
    // the old file, whose deletion it checks. The two patches meet at a tree
    // without the creations, built over stdin: listed as pathspecs, those of a
    // renamed folder overrun Windows' 32K command line.
    const deferred = await caseTwinCreations(worktree, changes);
    let createPath: string | null = null;
    if (deferred.length > 0) {
      createPath = join(tempDirectory, "case-renames.patch");
      const removal = `0 ${"0".repeat(sourceHash.length)}`;
      const middle = await pinnedTree(
        git,
        effectiveTarget,
        deferred.map((path) => `${removal}\t${path}\0`),
        tempDirectory,
      );
      if (!middle) return "failed";
      for (const [output, from, to] of [
        [patchPath, sourceHash, middle],
        [createPath, middle, effectiveTarget],
      ] as const) {
        const split = await invoke(git, [...diffArgs, `--output=${output}`, from, to], restore);
        if (split.error || split.code !== 1) return "failed";
      }
    }

    const checkArgs = [
      ...config,
      "apply",
      "--whitespace=nowarn",
      "--no-ignore-whitespace",
      "--check",
    ];
    const checkOptions = { ...restore, env: { LC_ALL: "C" } };
    // `-v` reports every hunk git matched away from its recorded line.
    const verbose = await invoke(git, [...checkArgs, "-v", patchPath], checkOptions);
    // The probe index: see `misplacedHunkPaths` and the drift probe below.
    const probeEnv: Record<string, string> = {
      GIT_INDEX_FILE: join(tempDirectory, "probe-index"),
    };
    if (git.env?.GIT_DIR && git.cwd) probeEnv.GIT_WORK_TREE = git.cwd;
    if (verbose.code !== 0) {
      if (verbose.error) return "failed";
      // A failed `-v` check also prints the file lines a hunk searched for,
      // which `applyCheckPaths` would read as git's own messages.
      const check = await invoke(git, [...checkArgs, patchPath], checkOptions);
      if (check.error) return "failed";
      // `apply --check` failing does not prove the worktree drifted: a patch
      // git cannot parse fails identically. When the worktree still matches
      // the source snapshot, the patch is at fault — report that instead of
      // blaming the worktree and sending the user to clean an already clean
      // one.
      //
      // The probe runs against its own index seeded from `sourceHash`, never
      // the repository's: a private repo never writes its index at all (its
      // snapshots use alternates), so `git diff <commit>` there reports every
      // path as deleted, and a user's real index may carry staged adds or
      // deletes that are not worktree drift. `read-tree` records no stat data,
      // so the comparison must fall back to content — which is what
      // `diff.autoRefreshIndex` controls, hence pinning it. Reading the
      // worktree side is the one restore step `core.safecrlf` reaches (apply,
      // `hash-object` without `-w` and `checkout-index` never consult it):
      // pinned off as in `addWorktree`, so a text attribute cannot buffer one
      // warning per file. The extension's own directories are left out: their
      // files drift every turn, and an old snapshot holding them would always
      // read as a conflict.
      if (!(await readTree(git, sourceHash, probeEnv))) return "failed";
      const tracked = await invoke(
        git,
        [
          ...config,
          "-c",
          "core.safecrlf=false",
          "-c",
          "diff.autoRefreshIndex=true",
          // Not `--no-relative`: git before 2.28 rejects it (see `diffArgs`).
          "-c",
          "diff.relative=false",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--quiet",
          sourceHash,
          "--",
          ...ownedPaths.map((path) => `:(top,exclude,literal)${path}`),
        ],
        { env: probeEnv, timeoutMs: RESTORE_TIMEOUT_MS },
      );
      // `diff --quiet` exits 1 on differences; anything else non-zero is git failing (missing object, unreadable file).
      if (tracked.error || (tracked.code !== 0 && tracked.code !== 1)) return "failed";
      const conflict = { conflictedFiles: applyCheckPaths(check.stderr) };
      if (tracked.code === 1) return conflict;
      if (check.stderr.includes("already exists in working directory")) return conflict;
      return "failed";
    }
    const misplaced = await misplacedHunkPaths(
      git,
      sourceHash,
      patchPath,
      verbose.stderr,
      config,
      probeEnv,
    );
    if (!misplaced) return "failed";
    if (misplaced.length > 0) return { conflictedFiles: misplaced };

    if (checkOnly) return { restoredFiles };
    // `git apply` converts the files it writes under the attributes on disk
    // before the patch, so a restore that changes a `.gitattributes` wrote
    // them the source's way (CRLF where the target holds no `eol=crlf`), and
    // the next restore read them as drift. The files apply writes as exactly
    // the target's blob are checked out again from it, under the target's
    // attributes, as `git checkout` would write them. The index is seeded
    // before apply, so only the checkout can fail once the patch landed; an
    // edit landing between the hash and the checkout is overwritten.
    // ponytail: a drifted file keeps the source's conversion; re-convert the
    // merged blob (`apply --cached` on a scratch index) if that ever matters.
    const exact = await exactRestorePaths(git, changes, config);
    const reconvert = restoredFiles.some((path) => ATTRIBUTES_FILE.test(path)) ? exact : [];
    if (!reconvert) return "failed";
    const targetEnv: Record<string, string> = {
      GIT_INDEX_FILE: join(tempDirectory, "target-index"),
    };
    if (git.env?.GIT_DIR) targetEnv.GIT_WORK_TREE = worktree;
    if (reconvert.length > 0) {
      if (!(await readTree(git, effectiveTarget, targetEnv))) return "failed";
    }
    const editsDirectory = join(tempDirectory, "edits");
    const edited = await copyEditedFiles(worktree, changes, exact, editsDirectory);
    const permissions = await filePermissions(worktree, changes);
    // The manual steps an interrupted restore is reported with put every file
    // at the source, so the copies outlive it: moved to a name the startup
    // sweep leaves alone or, failing that, left where they are.
    const interrupted = async (): Promise<{ interrupted: true; savedEdits?: string }> => {
      if (edited.length === 0) return { interrupted: true };
      const kept = join(tmpdir(), `omp-undo-redo-edits-${randomUUID()}`);
      try {
        await renameWithRetry(editsDirectory, kept);
        return { interrupted: true, savedEdits: kept };
      } catch {
        tempDirectory = null;
        return { interrupted: true, savedEdits: editsDirectory };
      }
    };
    const applyArgs = [...config, "apply", "--whitespace=nowarn", "--no-ignore-whitespace"];
    let applied = await invoke(git, [...applyArgs, patchPath], restore);
    // Never spawned, so nothing was written: no rollback (see below).
    if (applied.error === "unavailable") return "failed";
    if (applied.code === 0 && createPath) {
      applied = await invoke(git, [...applyArgs, createPath], restore);
    } else if (applied.code !== 0 && !applied.error && applied.stderr) {
      // Apply checks the whole patch before writing any of it, so when
      // `--check` repeats its failure word for word, apply stopped at that
      // check and wrote nothing: the user changed a path since the check
      // above. No rollback, which would read a file they deleted or emptied
      // as one apply removed and restore it. A failed write leaves other
      // messages (git's write error vs. the paths it removed), and a killed
      // or timed-out apply may have written: both still roll back, as does
      // a failed case-rename patch (the first one already wrote). The
      // comparison runs in apply's own locale; the paths are read under
      // `LC_ALL=C`, as `applyCheckPaths` expects.
      const recheck = await invoke(git, [...applyArgs, "--check", patchPath], restore);
      if (!recheck.error && recheck.code !== 0 && recheck.stderr === applied.stderr) {
        const check = await invoke(git, [...checkArgs, patchPath], checkOptions);
        return { conflictedFiles: check.error ? [] : applyCheckPaths(check.stderr) };
      }
    }
    // `git apply` only warns, and still exits 0, when it cannot unlink a file
    // (on Windows one another process holds open), so a deletion is verified
    // on disk (`D` only: a typechange is no plain unlink). A deleted path
    // whose case twin was served as the same file (`deferred`) is skipped: a
    // case-insensitive file system shows the new file under the old name.
    // A directory in its place is not the deleted file (the same patch
    // recreated the path as a folder), and a path below a link the patch
    // created reads through that link: neither is checked.
    // Any error but "no such path" counts as still there: unknown is not gone.
    const twinned = new Set(deferred.map((path) => path.toLowerCase()));
    const createdLinks = new Set(
      changes.filter((change) => change.targetMode === "120000").map((change) => change.path),
    );
    const belowCreatedLink = (path: string) => {
      for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
        if (createdLinks.has(path.slice(0, end))) return true;
      }
      return false;
    };
    let lingering = false;
    if (applied.code === 0) {
      for (const { path, status } of changes.filter(isApplied)) {
        if (status !== "D" || twinned.has(path.toLowerCase()) || belowCreatedLink(path)) continue;
        const gone = await lstat(join(worktree, path)).then(
          (stats) => stats.isDirectory(),
          (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR",
        );
        if (!gone) {
          debugLog({ event: "restore-lingering", path });
          lingering = true;
          break;
        }
      }
    }
    if (applied.code === 0 && !lingering) {
      let complete = true;
      if (reconvert.length > 0) {
        // Without stat data in the index every path is rewritten.
        const checkout = await invoke(git, [...config, "checkout-index", "-f", "-z", "--stdin"], {
          env: targetEnv,
          stdin: reconvert.map((path) => `${path}\0`).join(""),
          ...restore,
        });
        complete = !checkout.error && checkout.code === 0;
      }
      await restorePermissions(worktree, changes, permissions, true);
      return complete ? { restoredFiles } : await interrupted();
    }
    const editedPaths = new Set(edited);
    const unedited = changes.filter((change) => !editedPaths.has(change.path));
    await rollbackPartialApply(git, worktree, sourceHash, unedited, tempDirectory, config).catch(
      (error: unknown) => debugLog({ event: "restore-rollback-failed", error: String(error) }),
    );
    const editsBack = await restoreEditedFiles(
      git,
      worktree,
      edited,
      editsDirectory,
      patchPath,
      applyArgs,
    );
    await restorePermissions(worktree, changes, permissions, false);
    // Where the check above passed again: the worktree is back at the source
    // (edits outside the hunks aside), so a retry is all the user needs.
    const back = await invoke(git, [...checkArgs, patchPath], checkOptions);
    return editsBack && !back.error && back.code === 0 ? "failed" : await interrupted();
  } catch (error) {
    debugLog({ event: "restore-failed", error: String(error) });
    // Nothing from `git apply` on can throw (`invoke` returns its errors; both
    // rollbacks and every `chmod` are caught), so an exception here means
    // nothing was written.
    return "failed";
  } finally {
    if (tempDirectory !== null) {
      await rm(tempDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
