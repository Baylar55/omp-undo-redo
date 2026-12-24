import { mkdir, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { finishAfterTurn, prepareBeforeTurn } from "../../src/snapshot/capture.js";
import { releaseCheckpoint } from "../../src/snapshot/checkpoint-refs.js";
import { defaultPool } from "../../src/snapshot/index-leases.js";
import { applyCheckpoint } from "../../src/snapshot/restore.js";
import { snapshotRunnerEnv, storeEnv } from "../../src/store/git-store.js";
import { GcQueue } from "../../src/store/maintenance/gc.js";
import { gcPendingPath, markGcPending } from "../../src/store/refs.js";
import type { GitCheckpoint, GitRepository, GitRunner } from "../../src/types.js";
import { git, gitRepository, makeRepository, rmRetry } from "../helpers/index.js";

/** Files outside the sparse checkout; the clone never downloaded them. */
const OUTSIDE = {
  "out/.gitignore": "outside rules\n",
  "out/deep/.gitignore": "deep rules\n",
  "out/deep/file.txt": "deep\n",
  "out/file.txt": "outside\n",
};

let server: string;
let root: string;
let clone: string;
let repository: GitRepository;
let snap: GitRunner;
let store: GitRunner;
let outsideIds: string[];

const file = (path: string) => join(clone, path);
const content = (path: string) => readFile(file(path), "utf8").catch(() => null);

/** The files of `OUTSIDE` that neither the clone nor the store holds. Asked in
 *  the store, so that the question itself downloads nothing. */
async function notDownloaded(): Promise<number> {
  const found = await store(["cat-file", "--batch-check"], { stdin: `${outsideIds.join("\n")}\n` });
  return found.stdout.split("\n").filter((line) => line.endsWith(" missing")).length;
}

async function turn(session: string, edit: () => Promise<unknown>): Promise<GitCheckpoint> {
  const before = await prepareBeforeTurn(snap, session, defaultPool, undefined, repository);
  if (before.status !== "git") throw new Error(before.reason);
  await edit();
  const after = await finishAfterTurn(snap, before.checkpoint, null, null, defaultPool);
  if (after.status !== "git") throw new Error(after.reason);
  return after.checkpoint;
}

beforeEach(async () => {
  server = await makeRepository("omp-undo-redo-server-");
  await git(server, ["config", "uploadpack.allowFilter", "true"]);
  await git(server, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  await mkdir(join(server, "in"));
  await mkdir(join(server, "out", "deep"), { recursive: true });
  await writeFile(join(server, ".gitignore"), "*.log\n");
  await writeFile(join(server, "in", "edited.txt"), "base\n");
  await writeFile(join(server, "in", "deleted.txt"), "delete me\n");
  for (const [path, text] of Object.entries(OUTSIDE)) await writeFile(join(server, path), text);
  await git(server, ["add", "."]);
  await git(server, ["commit", "-qm", "files"]);
  outsideIds = await Promise.all(
    Object.keys(OUTSIDE).map((path) => git(server, ["rev-parse", `HEAD:${path}`])),
  );

  root = await mkdtemp(join(tmpdir(), "omp-undo-redo-sparse-"));
  clone = join(root, "clone");
  const url = pathToFileURL(server).href;
  const lf = ["-c", "core.autocrlf=false"];
  await git(root, ["clone", "-q", ...lf, "--filter=blob:none", "--sparse", url, clone]);
  await git(clone, ["sparse-checkout", "init", "--cone"]);
  await git(clone, ["sparse-checkout", "set", "in"]);
  repository = await gitRepository(clone);
  snap = createGitRunner(clone, { env: snapshotRunnerEnv(repository) });
  store = createGitRunner(tmpdir(), { env: storeEnv(repository) });
  expect(await content("in/edited.txt")).toBe("base\n");
  expect(await notDownloaded()).toBe(outsideIds.length);
});

afterEach(async () => {
  await rmRetry(root);
  await rmRetry(server);
});

describe("partial clone with a sparse checkout", () => {
  it.each(["online", "offline"])(
    "captures, undoes and redoes turns without the files outside it (%s)",
    async (network) => {
      if (network === "offline") await rename(server, (server = `${server}-gone`));
      await writeFile(file("in/kept.log"), "ignored\n");

      const first = await turn("sparse", async () => {
        await writeFile(file("in/edited.txt"), "edited\n");
        await writeFile(file("in/added.txt"), "added\n");
        await git(clone, ["rm", "-q", "--cached", "in/deleted.txt"]);
        await rename(file("in/deleted.txt"), file("in/moved.txt"));
      });
      // Reuses the first turn's index. No longer ignoring `kept.log` puts it in
      // the after-snapshot only, so the restore below has to pin it.
      const second = await turn("sparse", () => writeFile(file(".gitignore"), "\n"));

      const undoSecond = await applyCheckpoint(snap, second.afterHash, second.beforeHash);
      expect(undoSecond.status).toBe("applied");
      expect(await content(".gitignore")).toBe("*.log\n");
      expect(await content("in/kept.log")).toBe("ignored\n");
      const undoFirst = await applyCheckpoint(snap, first.afterHash, first.beforeHash);
      expect(undoFirst.status).toBe("applied");
      expect(await content("in/edited.txt")).toBe("base\n");
      expect(await content("in/deleted.txt")).toBe("delete me\n");
      expect(await content("in/added.txt")).toBeNull();
      const redoFirst = await applyCheckpoint(snap, first.beforeHash, first.afterHash);
      expect(redoFirst.status).toBe("applied");
      expect(await content("in/edited.txt")).toBe("edited\n");
      expect(await content("in/added.txt")).toBe("added\n");
      expect(await notDownloaded()).toBe(outsideIds.length);
    },
  );

  it("takes a fresh snapshot when the store's gc deleted a file the reused index names", async () => {
    await writeFile(file("in/untracked.txt"), "untracked\n");
    const dropped = await turn("pruned", async () => undefined);
    await releaseCheckpoint(snap, dropped);
    await store(["prune", "--expire=now"]);
    const id = await git(clone, ["hash-object", "in/untracked.txt"]);
    expect((await store(["cat-file", "-e", id])).code).not.toBe(0);

    const kept = await turn("pruned", () => writeFile(file("in/untracked.txt"), "changed\n"));

    const undo = await applyCheckpoint(snap, kept.afterHash, kept.beforeHash);
    expect(undo.status).toBe("applied");
    expect(await content("in/untracked.txt")).toBe("untracked\n");
    expect(await notDownloaded()).toBe(outsideIds.length);
  });

  it("finishes the store's gc and keeps its checkpoints restorable", async () => {
    const checkpoint = await turn("gc", () => writeFile(file("in/edited.txt"), "edited\n"));
    await markGcPending(repository.storeDir);

    await new GcQueue((cwd, env) => createGitRunner(cwd, { env })).schedule(repository);

    // Only a gc that succeeded drops its claim on the mark.
    const mark = gcPendingPath(repository.storeDir);
    await expect(stat(mark)).rejects.toThrow("ENOENT");
    await expect(stat(`${mark}.running`)).rejects.toThrow("ENOENT");
    const undo = await applyCheckpoint(snap, checkpoint.afterHash, checkpoint.beforeHash);
    expect(undo.status).toBe("applied");
    expect(await content("in/edited.txt")).toBe("base\n");
    expect(await notDownloaded()).toBe(outsideIds.length);
  });

  it("downloads nothing on an orphan branch that still lists those files", async () => {
    await git(clone, ["checkout", "-q", "--orphan", "fresh"]);

    const checkpoint = await turn("orphan", () => writeFile(file("in/edited.txt"), "edited\n"));

    const undo = await applyCheckpoint(snap, checkpoint.afterHash, checkpoint.beforeHash);
    expect(undo.status).toBe("applied");
    expect(await content("in/edited.txt")).toBe("base\n");
    expect(await notDownloaded()).toBe(outsideIds.length);
  });
});
