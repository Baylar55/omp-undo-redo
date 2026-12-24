import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GitRunner } from "../types.js";
import { invoke, outputLines } from "../infra/git-runner.js";
import { debugLog } from "../infra/debug-log.js";
import { readTree, writeTree } from "../store/git-store.js";
import {
  AUTOCRLF_OFF_LINE,
  MOVED_OUT_FILE_LINE,
  NESTED_REPOSITORY_LINE,
  UNREADABLE_DIRECTORY_LINE,
  UNREADABLE_FILE_LINE,
  recordedExcludeRules,
} from "./markers.js";
import type { OutsideSnapshot } from "./markers.js";

/** Restore invocations get a far larger ceiling than the runner's default:
 *  diffing and applying a multi-GB binary change is slow but legitimate, and
 *  a killed `git apply` can leave the worktree half-written. The deadline
 *  exists only so a wedged child cannot hang the process forever. */
export const RESTORE_TIMEOUT_MS = 10 * 60 * 1000;

/** Paths of `paths` that `commit`'s own ignore rules exclude. The rules are
 *  materialized into a scratch worktree (`commit`'s `.gitignore` files only)
 *  so `check-ignore` evaluates them exactly as git would have when that
 *  commit was snapshotted. The exclude rules it recorded
 *  (`recordedExcludeRules`) head the root `.gitignore`: the same precedence
 *  as an excludes file (every `.gitignore` line overrides them), but above
 *  the repository's current `info/exclude` and global excludes, which still
 *  apply after them. Those are all a snapshot recording no rules gets. */
async function ignoredUnder(
  git: GitRunner,
  commit: string,
  paths: readonly string[],
  directory: string,
  label: string,
): Promise<string[] | null> {
  if (paths.length === 0) return [];
  const rules = join(directory, `${label}-rules`);
  await mkdir(rules);
  const env = { GIT_INDEX_FILE: join(directory, `${label}-index`), GIT_WORK_TREE: rules };
  if (!(await readTree(git, commit, env))) return null;
  // `icase`: case-insensitive file systems serve `.GITIGNORE` to git as `.gitignore`.
  const files = await invoke(git, ["ls-files", "-z", "--", ":(glob,icase)**/.gitignore"], { env });
  if (files.code !== 0) return null;
  // Only the rules above a path apply to it. Writing the rest too would make a
  // sparse partial clone download them one by one.
  const folders = new Set([""]);
  for (const path of paths) {
    const folded = path.toLowerCase();
    for (let end = folded.indexOf("/"); end !== -1; end = folded.indexOf("/", end + 1)) {
      folders.add(folded.slice(0, end + 1));
    }
  }
  const applying = files.stdout
    .split("\0")
    .filter((file) => file && folders.has(file.slice(0, -".gitignore".length).toLowerCase()));
  if (applying.length > 0) {
    const written = await invoke(git, ["checkout-index", "-z", "--stdin"], {
      env,
      stdin: applying.map((file) => `${file}\0`).join(""),
    });
    if (written.code !== 0) return null;
  }
  const recorded = await recordedExcludeRules(git, commit);
  if (!recorded) return null;
  if (recorded.length > 0) {
    const root = join(rules, ".gitignore");
    // git reads no symlinked `.gitignore`; removing the link keeps writes in the scratch dir.
    const own = await lstat(root).then(
      (stats) => (stats.isFile() ? readFile(root) : Buffer.alloc(0)),
      () => Buffer.alloc(0),
    );
    await rm(root, { force: true });
    const bom = own.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
    await writeFile(root, Buffer.concat([recorded, Buffer.from("\n"), own.subarray(bom)]));
  }
  const ignored = await invoke(git, ["check-ignore", "--no-index", "-z", "--stdin"], {
    env,
    stdin: paths.join("\0"),
  });
  if (ignored.error || (ignored.code !== 0 && ignored.code !== 1)) return null;
  return ignored.stdout.split("\0").filter(Boolean);
}

/** Snapshots omit ignored paths, so a path can be missing from a tree only
 *  because that tree's rules ignored it while the file stayed on disk.
 *  Restoring must leave such a path alone: deleting it destroys the user's
 *  ignored file (undoing a turn that un-ignored `.env` or force-added it), and
 *  creating it collides with the file still on disk (redoing that turn).
 *  Returns the `--index-info` entries pinning those paths to their
 *  `sourceHash` state. No `.gitignore` change is needed for this (`git add -f`
 *  alone does it), so every added or deleted path of `changes` (the
 *  `treeChanges` of the two snapshots) is checked; with neither, this check
 *  runs no git. */
export async function shieldIgnoredPaths(
  git: GitRunner,
  sourceHash: string,
  targetHash: string,
  changes: readonly TreeChange[],
  directory: string,
): Promise<string[] | null> {
  // The source mode/sha of an added path are zeros, which `--index-info` reads
  // as "remove", so one entry format pins both directions.
  const deleted = new Map<string, string>();
  const added = new Map<string, string>();
  for (const { sourceMode, sourceSha, status, path } of changes) {
    if (status === "D") deleted.set(path, `${sourceMode} ${sourceSha}`);
    else if (status === "A") added.set(path, `${sourceMode} ${sourceSha}`);
  }
  if (deleted.size === 0 && added.size === 0) return [];

  const keptOnDisk = await ignoredUnder(git, targetHash, [...deleted.keys()], directory, "target");
  const hiddenInSource = await ignoredUnder(
    git,
    sourceHash,
    [...added.keys()],
    directory,
    "source",
  );
  if (!keptOnDisk || !hiddenInSource) return null;
  const pinned = keptOnDisk.map((path) => `${deleted.get(path)}\t${path}\0`);
  if (hiddenInSource.length > 0) {
    const top = await invoke(git, ["rev-parse", "--show-toplevel"]);
    if (top.code !== 0) return null;
    const worktree = outputLines(top.stdout)[0];
    for (const path of hiddenInSource) {
      // Absent on disk means nothing to collide with: let the patch create it.
      const onDisk = await lstat(join(worktree, path)).then(
        () => true,
        () => false,
      );
      if (onDisk) pinned.push(`${added.get(path)}\t${path}\0`);
    }
  }
  return pinned;
}

/** `targetHash` with `pins` (`--index-info -z` entries) applied, or
 *  `targetHash` itself when there is nothing to pin. */
export async function pinnedTree(
  git: GitRunner,
  targetHash: string,
  pins: readonly string[],
  directory: string,
): Promise<string | null> {
  if (pins.length === 0) return targetHash;
  const env = { GIT_INDEX_FILE: join(directory, "pin-index") };
  if (!(await readTree(git, targetHash, env))) return null;
  const updated = await invoke(git, ["update-index", "-z", "--index-info"], {
    env,
    stdin: pins.join(""),
  });
  if (updated.code !== 0) return null;
  return writeTree(git, env, true);
}

interface SnapshotsOutside extends OutsideSnapshot {
  /** `--index-info -z` entries pinning every unreadable or moved-out file to
   *  its source entry (a removal when the source has none). */
  filePins: string[];
  /** `--index-info -z` entries pinning every path the two commits disagree
   *  on to its source entry (a removal when the source has none) under the
   *  extension's own directories and under unreadable directories. Only
   *  snapshots taken before the former were left out hold such paths;
   *  restoring them would delete the store's objects. An unreadable
   *  directory's entries in the snapshot that could not open it are missing. */
  keptPins: string[];
  /** Both commits carry `AUTOCRLF_OFF_LINE`. */
  autocrlfOff: boolean;
}

/** Paths neither commit holds the contents of. Nested repositories: gitlinks
 *  (a submodule or committed nested repository is recorded as its HEAD commit
 *  only, and `git apply` without an index skips gitlink hunks) plus the ones a
 *  snapshot left out for having no commit. `movedOutFiles`: undo must not
 *  delete one (`MOVED_OUT_FILE_LINE`), so redo finds it still there; they get
 *  `filePins`, like unreadable files. Unreadable files and directories: a
 *  snapshot's entries for one are stale or missing, so the restore must leave
 *  it on disk alone. `ownedPaths`: the extension's directories inside the
 *  worktree (`ownedPathsInWorktree`). Both get `keptPins`. Null when a commit
 *  is unreadable, or when a path to pin is not UTF-8: it is read as text with
 *  U+FFFD in place of the bad bytes, so a pin written from it would name
 *  another path and leave the real one to the patch. Also reads how both
 *  commits were captured (`autocrlfOff`). The listings are streamed,
 *  so memory stays bounded by what is kept, not by the tree's size.
 *  ponytail: lists every tree entry per restore; record gitlinks at capture
 *  time if undo in million-file trees gets slow. ponytail: a path really
 *  named with U+FFFD under a pinned folder fails the restore too; pin from
 *  raw bytes if that ever matters. */
export async function pathsOutsideSnapshots(
  git: GitRunner,
  sourceHash: string,
  targetHash: string,
  ownedPaths: readonly string[] = [],
): Promise<SnapshotsOutside | null> {
  const nested = new Set<string>();
  const movedOut = new Set<string>();
  const unreadable = new Set<string>();
  const unreadableDirectories = new Set<string>();
  let autocrlfOff = true;
  for (const commit of [sourceHash, targetHash]) {
    const object = await invoke(git, ["cat-file", "commit", commit]);
    if (object.error || object.code !== 0) return null;
    const message = object.stdout.slice(object.stdout.indexOf("\n\n") + 2);
    const lines = message.split("\n");
    if (!lines.includes(AUTOCRLF_OFF_LINE)) autocrlfOff = false;
    for (const line of lines) {
      if (line.startsWith(NESTED_REPOSITORY_LINE)) {
        nested.add(line.slice(NESTED_REPOSITORY_LINE.length));
      } else if (line.startsWith(MOVED_OUT_FILE_LINE)) {
        movedOut.add(JSON.parse(line.slice(MOVED_OUT_FILE_LINE.length)) as string);
      } else if (line.startsWith(UNREADABLE_FILE_LINE)) {
        unreadable.add(line.slice(UNREADABLE_FILE_LINE.length));
      } else if (line.startsWith(UNREADABLE_DIRECTORY_LINE)) {
        unreadableDirectories.add(line.slice(UNREADABLE_DIRECTORY_LINE.length));
      }
    }
  }
  const pinnedFiles = new Set([...unreadable, ...movedOut]);
  const sourceEntries = new Map<string, string>();
  // The first path to pin that is not UTF-8 (see the doc comment).
  let undecodable = [...pinnedFiles, ...unreadableDirectories].find((path) =>
    path.includes("\uFFFD"),
  );
  // Entries kept at their source state: [source, target].
  const keptEntries = [new Map<string, string>(), new Map<string, string>()] as const;
  // The roots themselves too: one snapshot may hold a file or symlink where
  // the other could not open a folder.
  const keptRoots = [
    ...ownedPaths,
    ...[...unreadableDirectories].map((directory) => directory.slice(0, -1)),
  ];
  const keptPrefixes = keptRoots.map((path) => `${path}/`);
  for (const [side, commit] of [sourceHash, targetHash].entries()) {
    // Entries: "<mode> <type> <object>\t<path>", a format `--index-info` reads.
    let partial = "";
    const feed = (chunk: string) => {
      const entries = (partial + chunk).split("\0");
      partial = entries.pop()!;
      for (const entry of entries) {
        const path = entry.slice(entry.indexOf("\t") + 1);
        if (entry.startsWith("160000 ")) nested.add(path);
        if (commit === sourceHash && pinnedFiles.has(path)) sourceEntries.set(path, entry);
        if (keptRoots.includes(path) || keptPrefixes.some((prefix) => path.startsWith(prefix))) {
          if (path.includes("\uFFFD")) undecodable ??= path;
          keptEntries[side]!.set(path, entry);
        }
      }
    };
    const tree = await invoke(git, ["ls-tree", "-r", "-z", "--full-tree", commit], {
      timeoutMs: RESTORE_TIMEOUT_MS,
      onStdout: feed,
    });
    if (tree.error || tree.code !== 0) return null;
    // A runner that ignores `onStdout` buffers instead; scanning twice is harmless.
    feed(`${tree.stdout}\0`);
  }
  if (undecodable !== undefined) {
    debugLog({ event: "restore-pin-not-utf8", path: undecodable });
    return null;
  }
  // Mode 0 with an all-zero id of the repository's hash length removes a path.
  const removal = `0 ${"0".repeat(sourceHash.length)}`;
  const [sourceKept, targetKept] = keptEntries;
  const keptPins: string[] = [];
  // Removals first: a source file may sit where the target has a directory.
  for (const path of targetKept.keys()) {
    if (!sourceKept.has(path)) keptPins.push(`${removal}\t${path}\0`);
  }
  for (const [path, entry] of sourceKept) {
    if (targetKept.get(path) !== entry) keptPins.push(`${entry}\0`);
  }
  return {
    nestedRepositories: [...nested].sort(),
    movedOutFiles: [...movedOut],
    unreadableFiles: [...unreadable].sort(),
    unreadableDirectories: [...unreadableDirectories].sort(),
    filePins: [...pinnedFiles].map(
      (path) => `${sourceEntries.get(path) ?? `${removal}\t${path}`}\0`,
    ),
    keptPins,
    autocrlfOff,
  };
}

/** `git apply --check` stderr (run under `LC_ALL=C`) lines that name a path:
 *  every failed hunk or binary patch ends in "<path>: patch does not apply";
 *  the other forms come from the worktree check of a path. */
const APPLY_CHECK_PATH = [
  /^error: (.+): (?:patch does not apply|already exists in working directory|wrong type|No such file or directory)$/,
  /^error: (.+) has type [0-7]+, expected [0-7]+$/,
];

/** The distinct paths `git apply --check` refused, in the order it named them. */
export function applyCheckPaths(stderr: string): string[] {
  const paths = new Set<string>();
  for (const line of stderr.split(/\r?\n/)) {
    for (const pattern of APPLY_CHECK_PATH) {
      const match = pattern.exec(line);
      if (match) {
        paths.add(match[1]);
        break;
      }
    }
  }
  return [...paths];
}

/** `git apply --check -v` stderr (run under `LC_ALL=C`) for a hunk that
 *  matched away from its recorded line. */
const HUNK_OFFSET = /^Hunk #(\d+) succeeded at \d+ \(offset (-?\d+) lines?\)\.$/;
/** Unified-diff hunk header: old start, old count, new count (a count is 1
 *  when omitted). */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
/** Characters of a patch line kept to spot a header in it: far more than
 *  any header line needs, so a huge content line costs no memory. */
const LINE_PREFIX = 64 * 1024;
const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

type Hunk = [oldStart: number, oldCount: number, newCount: number];

/** Paths whose hunks a passing `git apply --check -v` placed somewhere the
 *  file's lines did not move to. Git takes the nearest match of a hunk's
 *  lines at any offset, so once the user edits the turn's lines, an
 *  identical block elsewhere in the file matches instead and the restore
 *  would rewrite that block. A hunk is in place when the worktree's drift
 *  from `sourceHash` leaves its old lines untouched and shifts them by
 *  exactly git's offset, so lines merely inserted or removed above it keep
 *  restoring. `checkStderr`: that check's output; `patchPath`: its patch,
 *  made from `sourceHash`; `probeEnv`: a scratch index to diff the worktree
 *  through; `config`: apply's `-c` args. Null when git fails.
 *  shortcut: only files with an offset hunk are diffed (a hunk matching at
 *  its own line after drift moved its block needs an identical copy at
 *  exactly that line); diff every patched file if that is ever seen. */
export async function misplacedHunkPaths(
  git: GitRunner,
  sourceHash: string,
  patchPath: string,
  checkStderr: string,
  config: readonly string[],
  probeEnv: Record<string, string>,
): Promise<string[] | null> {
  // Patch number ("Checking patch" lines follow the patch file's order) →
  // hunk number → offset.
  const offsets = new Map<number, Map<number, number>>();
  let patch = -1;
  for (const line of checkStderr.split(/\r?\n/)) {
    if (line.startsWith("Checking patch ")) patch += 1;
    const match = HUNK_OFFSET.exec(line);
    if (!match) continue;
    const hunks = offsets.get(patch) ?? new Map<number, number>();
    hunks.set(Number(match[1]), Number(match[2]));
    offsets.set(patch, hunks);
  }
  if (offsets.size === 0) return [];

  const sections = await patchSections(patchPath, new Set(offsets.keys()));
  if (!(await readTree(git, sourceHash, probeEnv))) return null;
  const misplaced: string[] = [];
  for (const [index, hunkOffsets] of offsets) {
    const section = sections.get(index);
    if (!section?.path) return null;
    const drift = await invoke(
      git,
      [
        ...config,
        "-c",
        "core.safecrlf=false",
        "-c",
        "diff.autoRefreshIndex=true",
        // Not `--no-relative`: git before 2.28 rejects it (see `restore.ts`).
        "-c",
        "diff.relative=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--text",
        "-U0",
        "--inter-hunk-context=0",
        sourceHash,
        "--",
        `:(top,literal)${section.path}`,
      ],
      { env: probeEnv, timeoutMs: RESTORE_TIMEOUT_MS },
    );
    if (drift.error || drift.code !== 0) return null;
    const changes = drift.stdout
      .split("\n")
      .map(hunkHeader)
      .filter((header) => header !== null);
    const inPlace = section.hunks.every(([start, count], hunk) => {
      const end = start + count - 1;
      let shift = 0;
      for (const [from, removed, added] of changes) {
        // `removed` 0: lines inserted after line `from`.
        if (removed === 0 ? from >= start && from < end : from <= end && from + removed > start) {
          return false;
        }
        if (from < start) shift += added - removed;
      }
      return shift === (hunkOffsets.get(hunk + 1) ?? 0);
    });
    if (!inPlace) misplaced.push(section.path);
  }
  return misplaced;
}

function hunkHeader(line: string): Hunk | null {
  const match = HUNK_HEADER.exec(line);
  return match && [Number(match[1]), Number(match[2] ?? 1), Number(match[3] ?? 1)];
}

/** Old path (null for an added file) and hunks of each patch in `patchPath`
 *  whose position (0-based) is in `wanted`. Streamed: the patch can carry
 *  multi-GB binary data. Only "\n" ends a line, as for `git apply`: a lone
 *  "\r" belongs to a content line. */
async function patchSections(
  patchPath: string,
  wanted: ReadonlySet<number>,
): Promise<Map<number, { path: string | null; hunks: Hunk[] }>> {
  const sections = new Map<number, { path: string | null; hunks: Hunk[] }>();
  let index = -1;
  let section: { path: string | null; hunks: Hunk[] } | undefined;
  const visit = (line: string) => {
    if (line.startsWith("diff --git ")) {
      index += 1;
      section = wanted.has(index) ? { path: null, hunks: [] } : undefined;
      if (section) sections.set(index, section);
      return;
    }
    if (!section) return;
    const header = hunkHeader(line);
    if (header) section.hunks.push(header);
    // Past the first hunk, a "--- " line is a removed "-- " line.
    else if (section.hunks.length === 0 && line.startsWith("--- ")) {
      section.path = headerPath(line.slice(4));
    }
  };
  let line = "";
  for await (const chunk of createReadStream(patchPath, { encoding: "utf8" })) {
    const text = chunk as string;
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      visit(line + text.slice(start, end));
      line = "";
      start = end + 1;
    }
    if (line.length < LINE_PREFIX) line += text.slice(start, start + LINE_PREFIX - line.length);
  }
  visit(line);
  return sections;
}

/** The path of a "--- a/<path>" header field; null for "/dev/null". Git
 *  C-quotes a path holding special bytes and appends a tab to one holding a
 *  space. */
function headerPath(field: string): string | null {
  let name = field.endsWith("\t") ? field.slice(0, -1) : field;
  if (name.startsWith('"') && name.endsWith('"')) {
    const quoted = Buffer.from(name.slice(1, -1), "utf8");
    const bytes: number[] = [];
    for (let index = 0; index < quoted.length; index += 1) {
      if (quoted[index] !== 0x5c) {
        bytes.push(quoted[index]!);
        continue;
      }
      index += 1;
      const escape = String.fromCharCode(quoted[index]!);
      if (escape >= "0" && escape <= "7") {
        bytes.push(parseInt(quoted.toString("latin1", index, index + 3), 8));
        index += 2;
      } else {
        bytes.push(C_ESCAPES[escape] ?? quoted[index]!);
      }
    }
    name = Buffer.from(bytes).toString("utf8");
  }
  return name.startsWith("a/") ? name.slice(2) : null;
}

/** One `diff-tree -r --no-renames` record. */
export interface TreeChange {
  sourceMode: string;
  targetMode: string;
  sourceSha: string;
  targetSha: string;
  status: string;
  path: string;
}

/** Every path that differs between `sourceHash` and `targetHash`, gitlinks
 *  included. Null when git fails. */
export async function treeChanges(
  git: GitRunner,
  sourceHash: string,
  targetHash: string,
): Promise<TreeChange[] | null> {
  const changes = await invoke(
    git,
    ["diff-tree", "-r", "-z", "--no-renames", sourceHash, targetHash],
    { timeoutMs: RESTORE_TIMEOUT_MS },
  );
  if (changes.error || changes.code !== 0) return null;
  // Raw records: ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0".
  const fields = changes.stdout.split("\0");
  const records: TreeChange[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [sourceMode, targetMode, sourceSha, targetSha, status] =
      fields[index]!.slice(1).split(" ");
    records.push({
      sourceMode: sourceMode!,
      targetMode: targetMode!,
      sourceSha: sourceSha!,
      targetSha: targetSha!,
      status: status!,
      path: fields[index + 1]!,
    });
  }
  return records;
}

/** `--index-info -z` entries pinning every path of `changes` under one of
 *  `repositories` to its source entry (a removal when the source has none).
 *  A turn that adds or removes a folder's `.git` leaves its files in one
 *  snapshot only, so a file the other one lacks may have been there all along:
 *  deleting it would destroy it, creating it collides with it. Null when a
 *  path to pin is not UTF-8 (see `pathsOutsideSnapshots`). */
export function nestedRepositoryPins(
  changes: readonly TreeChange[],
  repositories: readonly string[],
): string[] | null {
  const prefixes = repositories.map((path) => `${path}/`);
  const pins: string[] = [];
  for (const { sourceMode, sourceSha, path } of changes) {
    if (!prefixes.some((prefix) => path.startsWith(prefix))) continue;
    if (path.includes("\uFFFD")) {
      debugLog({ event: "restore-pin-not-utf8", path });
      return null;
    }
    pins.push(`${sourceMode} ${sourceSha}\t${path}\0`);
  }
  return pins;
}

/** A record git apply touches: it leaves gitlinks alone and
 *  `pathsOutsideSnapshots` reports them. */
export const isApplied = (change: TreeChange) =>
  change.sourceMode !== "160000" && change.targetMode !== "160000";

/** Paths of `paths` (worktree root relative, `/`-separated) with a symlink or
 *  junction above them in `worktree`. Git for Windows takes a junction for a
 *  folder: `add -A` snapshots what it points at, and `git apply` writes and
 *  deletes through it without its "beyond a symbolic link" guard firing, so
 *  undoing a turn that created one deleted the files outside the worktree.
 *  Node's `lstat` reports junctions as symlinks. The path itself is not
 *  checked: a tracked symlink is restored as a link, never followed. A link in
 *  `removedLinks` (symlink paths the same patch deletes or replaces) is gone
 *  before anything is written below it, so such a path is not beyond a link
 *  (if the unlink silently fails, git writes through it anyway: the check
 *  after apply rolls back, but cannot recover what landed outside).
 *  Throws when an ancestor cannot be inspected, so an unknown is never applied. */
export async function pathsBeyondLinks(
  worktree: string,
  paths: readonly string[],
  removedLinks: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const linked = new Map<string, Promise<boolean>>();
  const isLink = (directory: string) => {
    let result = linked.get(directory);
    if (!result) {
      result = lstat(join(worktree, directory)).then(
        (stats) => stats.isSymbolicLink(),
        (error: NodeJS.ErrnoException) => {
          // Absent: apply creates a real directory there.
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
          throw error;
        },
      );
      linked.set(directory, result);
    }
    return result;
  };
  const beyond: string[] = [];
  for (const path of paths) {
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const ancestor = path.slice(0, end);
      if (await isLink(ancestor)) {
        if (!removedLinks.has(ancestor)) beyond.push(path);
        break;
      }
    }
  }
  return beyond;
}
