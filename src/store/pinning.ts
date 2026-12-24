import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { GitRepository, GitRunner } from "../types.js";
import { invoke } from "../infra/git-runner.js";
import {
  borrowsObjects,
  isPartialClone,
  missingObjects,
  snapshotRunnerEnv,
  storeEnv,
} from "./git-store.js";

/** Copies into a Git-mode store every object of a snapshot that the store
 *  only borrows and the user's HEAD does not reach: content of a reset or
 *  amended commit, a blob staged and then dropped, an old version a file was
 *  reverted to. Those survive the user's `gc` only for its grace periods,
 *  and `reflog expire --expire=now` + `gc --prune=now` would break the
 *  snapshot at once. What HEAD reaches stays shared, so capture never copies
 *  the repository: a user who rewrites history and prunes it on purpose
 *  loses the checkpoints that need it, and restoring them reports a failure.
 *  An unborn HEAD reaches nothing: every staged blob the store lacks is
 *  copied (the index is where an unborn repository's snapshot content can
 *  already exist). A clean worktree costs one `diff-tree`; objects the
 *  capture itself wrote are loose in the store and cost a `stat` each.
 *  The store's own gc would drop these copies again while the user's
 *  repository still holds the object (prune deletes loose duplicates of any
 *  pack, alternates' included; `repack -l` skips borrowed objects), so every
 *  store gc first moves them into a kept pack (`pinStoreObjects`). */
export async function pinBorrowedObjects(
  git: GitRunner,
  repository: GitRepository,
  tree: string,
): Promise<boolean> {
  if (!borrowsObjects(repository)) return true;
  const env = snapshotRunnerEnv(repository);
  const changed = await invoke(
    git,
    ["diff-tree", "-r", "-t", "-z", "--no-renames", "HEAD", tree, "--"],
    { env },
  );
  const candidates = new Set<string>();
  if (changed.code === 0) {
    // Raw records: ":<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0".
    const fields = changed.stdout.split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const [, mode, , sha] = fields[index]!.slice(1).split(" ");
      if (mode !== "160000" && sha && !/^0+$/.test(sha)) candidates.add(sha);
    }
    // No difference means the snapshot is HEAD's own tree.
    if (candidates.size > 0) candidates.add(tree);
  } else {
    if (changed.error) return false;
    const head = await invoke(git, ["rev-parse", "--verify", "-q", "HEAD"], { env });
    if (head.code === 0 || head.error) return false;
    // The index lists every staged path, so its listing grows with the tree:
    // it is streamed and only the ids are kept. Entries are
    // "<mode> <object> <stage>\t<path>\0"; a chunk may end mid-entry.
    let partial = "";
    const feed = (chunk: string) => {
      const entries = (partial + chunk).split("\0");
      partial = entries.pop()!;
      for (const entry of entries) {
        const [mode, sha] = entry.split(" ", 2);
        if (sha && mode !== "160000") candidates.add(sha);
      }
    };
    const staged = await invoke(git, ["ls-files", "-s", "-z"], { env, onStdout: feed });
    if (staged.code !== 0) return false;
    // A runner that ignores `onStdout` buffers instead; the NUL flushes the
    // last entry.
    feed(`${staged.stdout}\0`);
    candidates.add(tree);
  }
  const objects = join(repository.storeDir, "objects");
  const loose = await Promise.all(
    [...candidates].map((id) =>
      stat(join(objects, id.slice(0, 2), id.slice(2))).then(
        () => true,
        () => false,
      ),
    ),
  );
  const unknown = [...candidates].filter((_, index) => !loose[index]);
  if (unknown.length === 0) return true;
  // Only the store's own objects are visible.
  let borrowed = await missingObjects(git, unknown, {
    GIT_DIR: repository.storeDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "",
  });
  if (borrowed && borrowed.length > 0 && changed.code !== 0 && (await isPartialClone(git))) {
    // The index of an orphan branch also lists the files outside a sparse
    // checkout. Never downloaded, they are in no snapshot of an unborn HEAD,
    // and packing them would fetch them.
    const missing = await missingObjects(git, borrowed, storeEnv(repository));
    const absent = new Set(missing);
    borrowed = missing && borrowed.filter((id) => !absent.has(id));
  }
  if (!borrowed) return false;
  if (borrowed.length === 0) return true;
  const packed = await invoke(git, ["pack-objects", "-q", join(objects, "pack", "pack")], {
    env,
    stdin: `${borrowed.join("\n")}\n`,
  });
  return packed.code === 0;
}

/** Content of the `.keep` file that marks a store's pins pack. */
const PINS_KEEP = "omp-undo-redo pins\n";

/** Runs right before a Git-mode store's prune and gc: packs every object the
 *  store's refs reach and the user's HEAD does not, borrowed ones included,
 *  into one pack kept from both (`.keep`), then unkeeps the previous pins
 *  pack so the same gc reclaims what no ref needs any more. Without it the
 *  gc would drop `pinBorrowedObjects`' copies (see there), and the user's
 *  `reflog expire --expire=now --all && gc --prune=now` would then break the
 *  snapshot. `--objects-edge-aggressive` also leaves out the blobs HEAD's
 *  tree holds: snapshot commits have no parent, so plain `--objects` would
 *  copy the whole checkout. An unborn HEAD reaches nothing, so everything is
 *  pinned. Any failure keeps the previous pins pack, so the gc then loses
 *  at most the copies made since. Private-Git stores borrow nothing.
 *  The caller holds the store lock (`GcQueue`) across pin, prune and gc, or
 *  two processes could unkeep each other's pins pack.
 *  shortcut: captures do not wait for that lock (a gc can run for an hour), so
 *  one running meanwhile can lose its copy to this gc until the next
 *  maintenance re-pins it; only an aggressive user prune inside that gap loses
 *  data. Pin once more after the gc if that is ever seen. */
export async function pinStoreObjects(
  git: GitRunner,
  repository: GitRepository,
  timeoutMs: number,
): Promise<void> {
  if (!borrowsObjects(repository)) return;
  const head = await invoke(git, ["rev-parse", "--verify", "-q", "HEAD"], {
    env: { GIT_DIR: repository.gitDir },
  });
  if (head.error) return;
  const headHash = head.code === 0 ? head.stdout.trim() : "";
  const packDir = join(repository.storeDir, "objects", "pack");
  // The object list grows with everything the snapshots hold apart from
  // HEAD, so rev-list's output is piped into pack-objects, never held whole.
  // pack-objects' clock also runs while rev-list walks: two steps' budget.
  const input = new PassThrough();
  const packing = invoke(git, ["pack-objects", "-q", join(packDir, "pack")], {
    input,
    timeoutMs: 2 * timeoutMs,
  });
  let count = 0;
  let partial = "";
  const feed = (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop()!;
    // Edges ("-<id>") are HEAD's commits, not objects to pin.
    const objects = lines.filter((line) => line && !line.startsWith("-"));
    count += objects.length;
    if (objects.length > 0) input.write(`${objects.join("\n")}\n`);
  };
  // A snapshot whose content the user already pruned stays broken; it must
  // not keep every other snapshot from being pinned.
  const listed = await invoke(
    git,
    [
      "rev-list",
      "--objects",
      "--objects-edge-aggressive",
      "--missing=allow-any",
      "--all",
      ...(headHash ? ["--not", headHash] : []),
    ],
    { timeoutMs, onStdout: feed },
  );
  // A runner that ignores `onStdout` buffers instead; the newline flushes
  // the last line.
  feed(`${listed.stdout}\n`);
  const complete = listed.code === 0 && !listed.error;
  // A line that is no object id makes pack-objects die before it writes a
  // pack: a partial list must not be kept, and an empty one would still
  // write an empty pack.
  input.end(complete && count > 0 ? undefined : "abort\n");
  const packed = await packing;
  if (!complete) return;
  let kept = "";
  if (count > 0) {
    const hash = packed.stdout.trim();
    if (packed.code !== 0 || packed.error || !/^[0-9a-f]{40,64}$/.test(hash)) return;
    kept = `pack-${hash}.keep`;
    try {
      await writeFile(join(packDir, kept), PINS_KEEP);
    } catch {
      return;
    }
  }
  // Only after the new pack is kept. Unchanged pins rebuild the same pack.
  const names = await readdir(packDir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".keep") || name === kept) continue;
    const path = join(packDir, name);
    if ((await readFile(path, "utf8").catch(() => "")) === PINS_KEEP) {
      await rm(path, { force: true }).catch(() => undefined);
    }
  }
}
