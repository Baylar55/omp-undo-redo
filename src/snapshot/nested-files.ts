import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { FileIdentity, GitRunner, NestedFiles } from "../types.js";
import { invoke } from "../infra/git-runner.js";
import { DEFAULT_EXCLUDES } from "../store/private-store.js";
import { treeChanges } from "./restore-scope.js";

/** Folder names not searched (`.git`, `node_modules`, build output): large,
 *  and nothing in them is written by hand. */
const SKIPPED_FOLDERS = new Set<string>(DEFAULT_EXCLUDES.map((entry) => entry.slice(0, -1)));

/** Null when `path` is missing, or on a file system without inode numbers. */
const identify = (path: string): Promise<FileIdentity | null> =>
  lstat(path, { bigint: true }).then(
    ({ dev, ino, birthtimeNs, mtimeNs }) =>
      ino === 0n ? null : { id: `${dev}:${ino}`, birthtimeNs, mtimeNs },
    () => null,
  );

/** The times tell a moved file from a new one that got a deleted file's inode
 *  number. An edit after the move changes the mtime; a birth time of 0 means
 *  the runtime or file system has none. */
const sameFile = (a: FileIdentity, b: FileIdentity) =>
  a.id === b.id &&
  (a.mtimeNs === b.mtimeNs || (a.birthtimeNs !== 0n && a.birthtimeNs === b.birthtimeNs));

/** The folders above `path`, outermost first. */
function foldersAbove(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** Every file inside the nested repositories of a before-snapshot: the
 *  gitlinks of `tree` plus `commitless` (left out of it for having no
 *  commit). Identities only: contents stay outside the snapshot. Best effort:
 *  what cannot be read is missing, and `/undo` treats such a file as before.
 *  shortcut: one `lstat` per file and turn (20,000 take 60-200 ms); cache by
 *  folder mtime if a workspace with huge submodules gets slow. */
export async function nestedFiles(
  git: GitRunner,
  worktree: string,
  tree: string,
  commitless: readonly string[],
): Promise<NestedFiles> {
  const files = new Map<string, FileIdentity & { path: string }>();
  // `-d` leaves out files but not gitlinks.
  const listed = await invoke(git, ["ls-tree", "-r", "-d", "-z", "--full-tree", tree]);
  const gitlinks = listed.stdout
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  const visit = async (folder: string): Promise<void> => {
    const entries = await readdir(join(worktree, folder), { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (entry) => {
        const path = `${folder}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!SKIPPED_FOLDERS.has(entry.name)) await visit(path);
          return;
        }
        const file = await identify(join(worktree, path));
        if (file) files.set(file.id, { ...file, path });
      }),
    );
  };
  await Promise.all([...gitlinks, ...commitless].map(visit));
  return files;
}

/** Paths `tree` adds over `beforeHash` that hold one of `files`, gone from its
 *  old place: the turn moved it out of a nested repository, so no snapshot
 *  before the move has it and deleting it on undo would lose it. Null when git
 *  fails.
 *  shortcut: not seen are a file copied and then deleted (another file), one
 *  replaced by an editor after the move, one moved over an existing file, and
 *  one whose new path needs a folder where the turn deleted a file (or the
 *  reverse): keeping that one would leave the deleted file unrestored. Those
 *  need the contents of nested repositories in the snapshot. */
export async function movedOutFiles(
  git: GitRunner,
  worktree: string,
  files: NestedFiles,
  beforeHash: string,
  tree: string,
): Promise<string[] | null> {
  const changes = await treeChanges(git, beforeHash, tree);
  if (!changes) return null;
  const deleted = new Set(changes.filter(({ status }) => status === "D").map(({ path }) => path));
  const deletedFrom = new Set([...deleted].flatMap(foldersAbove));
  const moved = await Promise.all(
    changes.map(async ({ status, path }) => {
      if (status !== "A") return false;
      const file = await identify(join(worktree, path));
      const origin = file && files.get(file.id);
      if (!origin || !sameFile(file, origin)) return false;
      // Still there: a hard link, or the folder only lost its `.git`.
      if ((await identify(join(worktree, origin.path)))?.id === file.id) return false;
      return !deletedFrom.has(path) && !foldersAbove(path).some((folder) => deleted.has(folder));
    }),
  );
  return changes.filter((_, index) => moved[index]).map(({ path }) => path);
}
