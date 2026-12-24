import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { finishAfterTurn, prepareBeforeTurn } from "../../src/snapshot/capture.js";
import { defaultPool } from "../../src/snapshot/index-leases.js";
import { applyCheckpoint } from "../../src/snapshot/restore.js";
import { snapshotRunnerEnv } from "../../src/store/git-store.js";
import type { GitCheckpoint, GitRepository, GitRunner } from "../../src/types.js";
import { git, gitRepository, makeRepository, rmRetry } from "../helpers/index.js";

const version = await git(tmpdir(), ["version"]);
const [major, minor] = version.match(/\d+/g)!.map(Number) as [number, number];
const gitAtLeast = (wanted: number) => major > 2 || minor >= wanted;

let main: string;
let linkedRoot: string | undefined;
let cwd: string;
let repository: GitRepository;
let snap: GitRunner;

const file = (path: string) => join(cwd, path);
const content = (path: string) => readFile(file(path), "utf8").catch(() => null);

/** Every turn of a test reuses the index of the one before. */
async function turn(edit: () => Promise<unknown>): Promise<GitCheckpoint> {
  const before = await prepareBeforeTurn(snap, "sparse", defaultPool, undefined, repository);
  if (before.status !== "git") throw new Error(before.reason);
  await edit();
  const after = await finishAfterTurn(snap, before.checkpoint, null, null, defaultPool);
  if (after.status !== "git") throw new Error(after.reason);
  return after.checkpoint;
}

async function undo({ beforeHash, afterHash }: GitCheckpoint): Promise<string[]> {
  const result = await applyCheckpoint(snap, afterHash, beforeHash);
  if (result.status !== "applied") throw new Error(JSON.stringify(result));
  return result.restoredFiles.sort();
}

/** Paths of the snapshot `hash` under `out/`. */
async function snapshotted(hash: string): Promise<string[]> {
  const listed = await snap(["ls-tree", "-r", "--name-only", hash, "out/"]);
  return listed.stdout.split("\n").filter(Boolean);
}

// Before 2.34 `git add` takes no notice of the sparse checkout.
describe.skipIf(!gitAtLeast(34)).each(["plain", "index.sparse", "linked worktree"])(
  "sparse checkout (%s)",
  (kind) => {
    beforeEach(async () => {
      main = await makeRepository("omp-undo-redo-sparse-");
      await mkdir(join(main, "in"));
      await mkdir(join(main, "out"));
      await writeFile(join(main, "in", "file.txt"), "in\n");
      await writeFile(join(main, "in", "removed.txt"), "removed\n");
      await writeFile(join(main, "in", "staged.txt"), "staged\n");
      await writeFile(join(main, "out", ".gitignore"), "*.bin\n");
      await writeFile(join(main, "out", "file.txt"), "out\n");
      await writeFile(join(main, "out", "other.txt"), "other\n");
      await git(main, ["add", "."]);
      await git(main, ["commit", "-qm", "files"]);
      cwd = main;
      linkedRoot = undefined;
      if (kind === "linked worktree") {
        linkedRoot = await mkdtemp(join(tmpdir(), "omp-undo-redo-linked-"));
        cwd = join(linkedRoot, "tree");
        await git(main, ["worktree", "add", "-q", cwd]);
      }
      const folded = kind === "index.sparse" ? ["--sparse-index"] : [];
      await git(cwd, ["sparse-checkout", "init", "--cone", ...folded]);
      await git(cwd, ["sparse-checkout", "set", "in"]);
      repository = await gitRepository(cwd);
      snap = createGitRunner(cwd, { env: snapshotRunnerEnv(repository) });
      expect(await content("out/file.txt")).toBeNull();
    });

    afterEach(async () => {
      if (linkedRoot) await rmRetry(linkedRoot);
      await rmRetry(main);
    });

    it("undoes files a turn creates, changes and deletes outside it", async () => {
      const tracked = ["out/.gitignore", "out/file.txt", "out/other.txt"];
      const created = await turn(async () => {
        await mkdir(file("out"), { recursive: true });
        await writeFile(file("out/new.txt"), "new\n");
        // Ignored by a rule file that is itself outside the checkout.
        await writeFile(file("out/build.bin"), "build\n");
        await rm(file("in/removed.txt"));
        await git(cwd, ["rm", "-q", "in/staged.txt"]);
      });
      expect(await snapshotted(created.beforeHash)).toEqual(tracked);
      expect(await snapshotted(created.afterHash)).toEqual([...tracked, "out/new.txt"].sort());
      const changed = await turn(() => writeFile(file("out/new.txt"), "changed\n"));
      const deleted = await turn(() => rm(file("out/new.txt")));
      expect(await snapshotted(deleted.afterHash)).toEqual(tracked);

      expect(await undo(deleted)).toEqual(["out/new.txt"]);
      expect(await content("out/new.txt")).toBe("changed\n");
      expect(await undo(changed)).toEqual(["out/new.txt"]);
      expect(await content("out/new.txt")).toBe("new\n");
      expect(await undo(created)).toEqual(["in/removed.txt", "in/staged.txt", "out/new.txt"]);
      expect(await content("out/new.txt")).toBeNull();
      expect(await content("in/removed.txt")).toBe("removed\n");
      expect(await content("in/staged.txt")).toBe("staged\n");
      expect(await content("out/build.bin")).toBe("build\n");
      expect(await content("out/file.txt")).toBeNull();
    });

    // Before 2.36 git does not see a file that the sparse checkout left out and
    // that has appeared on disk since.
    it.skipIf(!gitAtLeast(36))("undoes a turn's edits to tracked files outside it", async () => {
      await mkdir(file("out"), { recursive: true });
      await writeFile(file("out/other.txt"), "user's edit\n");

      const edited = await turn(async () => {
        await writeFile(file("out/file.txt"), "turn's edit\n");
        await writeFile(file("in/file.txt"), "turn's edit\n");
      });
      const deleted = await turn(() => rm(file("out/other.txt")));
      // The reused index has to remember that the file is deleted, not left out.
      const recreated = await turn(() => writeFile(file("out/other.txt"), "recreated\n"));

      expect(await undo(recreated)).toEqual(["out/other.txt"]);
      expect(await content("out/other.txt")).toBeNull();
      expect(await undo(deleted)).toEqual(["out/other.txt"]);
      expect(await content("out/other.txt")).toBe("user's edit\n");
      expect(await undo(edited)).toEqual(["in/file.txt", "out/file.txt"]);
      expect(await content("out/file.txt")).toBe("out\n");
      expect(await content("in/file.txt")).toBe("in\n");
      expect(await content("out/other.txt")).toBe("user's edit\n");
    });

    it("captures a turn while files outside it are staged that HEAD lacks", async () => {
      // As in a merge in progress: the index names files that no commit has yet,
      // and leaves them off disk.
      const id = await git(cwd, ["rev-parse", "HEAD:out/file.txt"]);
      await git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${id},out/merged.txt`]);
      await git(cwd, ["update-index", "--skip-worktree", "out/merged.txt"]);

      const edited = await turn(() => writeFile(file("in/file.txt"), "edited\n"));

      expect(await snapshotted(edited.afterHash)).toEqual([
        "out/.gitignore",
        "out/file.txt",
        "out/other.txt",
      ]);
      expect(await undo(edited)).toEqual(["in/file.txt"]);
    });

    it("captures edits to a file the user marked skip-worktree by hand", async () => {
      await git(cwd, ["update-index", "--skip-worktree", "in/file.txt"]);
      await git(cwd, ["config", "sparse.expectFilesOutsideOfPatterns", "true"]);

      const edited = await turn(() => writeFile(file("in/file.txt"), "edited\n"));

      expect(await undo(edited)).toEqual(["in/file.txt"]);
      expect(await content("in/file.txt")).toBe("in\n");
    });

    it("neither deletes nor brings back files when a turn changes which folders it holds", async () => {
      const widened = await turn(async () => {
        await git(cwd, ["sparse-checkout", "add", "out"]);
        await writeFile(file("out/file.txt"), "edited\n");
      });
      expect(await undo(widened)).toEqual(["out/file.txt"]);
      expect(await content("out/file.txt")).toBe("out\n");
      expect(await content("out/other.txt")).toBe("other\n");

      const narrowed = await turn(() => git(cwd, ["sparse-checkout", "set", "in"]));
      expect(await content("out/other.txt")).toBeNull();
      expect(await undo(narrowed)).toEqual([]);
      expect(await content("out/other.txt")).toBeNull();

      const disabled = await turn(async () => {
        await git(cwd, ["sparse-checkout", "disable"]);
        await writeFile(file("out/new.txt"), "new\n");
      });
      expect(await undo(disabled)).toEqual(["out/new.txt"]);
      expect(await content("out/other.txt")).toBe("other\n");
    });
  },
);
