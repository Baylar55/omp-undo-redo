import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { historyDirectory, historyPath } from "../../src/history/layout.js";
import { SessionHistoryStore } from "../../src/history/store.js";
import { writeExclusive } from "../../src/infra/fs.js";
import { resweepRetention } from "../../src/session/housekeeping.js";
import { SessionNavigation } from "../../src/session/navigation.js";
import { settleInterruptedRestore } from "../../src/session/recovery.js";
import { createServices } from "../../src/session/services.js";
import { GcQueue, runCaptureGc } from "../../src/store/maintenance/gc.js";
import { CheckpointOwnerRegistry } from "../../src/store/owners.js";
import type { GitCheckpoint, GitRepository, GitRunner } from "../../src/types.js";
import { context } from "../helpers/index.js";

const git: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
const reader = { getLeafId: () => "r1", getBranch: () => [], getEntry: () => undefined };
const noRunner = (): never => {
  throw new Error("no runner");
};

let root: string;
let repository: GitRepository;
let turn: GitCheckpoint;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "omp-failure-log-"));
  vi.stubEnv("OMP_UNDO_REDO_STORE_DIR", root);
  vi.stubEnv("OMP_UNDO_REDO_DEBUG", "1");
  const storeDir = join(root, "repos", "store.git");
  repository = { worktree: root, gitDir: storeDir, commonDir: storeDir, storeDir };
  await mkdir(historyDirectory(repository), { recursive: true });
  const ref = "refs/omp-undo-redo/history/test/1";
  turn = {
    kind: "git",
    repository,
    beforeHash: "a".repeat(40),
    beforeRef: `${ref}/before`,
    afterHash: "b".repeat(40),
    afterRef: `${ref}/after`,
    parentLeafId: "p1",
    leafId: "r1",
  };
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** The entries `debug.log` holds for `event`. */
async function logged(event: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(root, "debug.log"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === event);
}

/** Neither the result of these nor a logged git command shows what went wrong.
 *  Each keeps its outcome; `debug.log` names the error. */
describe("failures only the debug log explains", () => {
  it("keeps a navigation the host failed a cancellation", async () => {
    const navigation = new SessionNavigation(
      reader,
      () => git,
      undefined,
      async () => ({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: [],
      }),
    );
    await navigation.recordTurnEnd(turn);
    navigation.setNavigateTree(async () => {
      throw new Error("host broke");
    });
    expect(await navigation.undo()).toEqual({ status: "cancelled" });
    expect(navigation.snapshot().currentIndex).toBe(0);
    // The stack too: the message alone rarely says where the host failed.
    expect(await logged("navigate-tree-failed")).toEqual([
      expect.objectContaining({
        targetId: "p1",
        error: expect.stringMatching(/host broke\n\s+at /),
      }),
    ]);
  });

  it("restores although the restore intent could not be saved", async () => {
    const navigation = new SessionNavigation(
      reader,
      () => git,
      undefined,
      async () => ({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: [],
      }),
      { save: () => Promise.reject(new Error("disk full")), clear: async () => undefined },
    );
    await navigation.recordTurnEnd(turn);
    navigation.setNavigateTree(async () => ({ cancelled: false }));
    expect((await navigation.undo()).status).toBe("moved");
    expect(await logged("restore-intent-save-failed")).toEqual([
      expect.objectContaining({ error: expect.stringContaining("disk full") }),
    ]);
  });

  it("starts without the history it cannot adopt, silently when there is none", async () => {
    const missing = { status: "unavailable", reason: "missing" };
    const continuation = new SessionHistoryStore("continuation", repository, git);
    expect(await continuation.load(reader, "old")).toEqual(missing);
    expect(await logged("history-adopt-failed")).toEqual([]);

    await writeFile(historyPath(repository, "old"), "not json");
    expect(await continuation.load(reader, "old")).toEqual(missing);
    expect(await logged("history-adopt-failed")).toEqual([
      expect.objectContaining({ error: expect.stringContaining("SyntaxError") }),
    ]);
  });

  it("keeps the restore intent when the recovery of an interrupted undo fails", async () => {
    const store = new SessionHistoryStore("session", repository, git);
    const { beforeRef, beforeHash, afterRef, afterHash } = turn;
    const intent = { direction: "undo" as const, beforeRef, beforeHash, afterRef, afterHash };
    await store.saveRestoreIntent(intent);
    const ctx = context(root, "session");
    const state = { checkpoints: [turn], currentIndex: 0 };
    expect(await settleInterruptedRestore(ctx, store, state, intent, noRunner)).toBe(state);
    expect(await store.loadRestoreIntent()).toEqual(intent);
    expect(ctx.ui.notifications).toEqual([]);
    expect(await logged("restore-recovery-failed")).toEqual([
      expect.objectContaining({ error: expect.stringContaining("no runner") }),
    ]);
  });

  it("captures without an owner lease it cannot publish", async () => {
    await rm(join(repository.storeDir, "omp-undo-redo"), { recursive: true });
    await writeFile(join(repository.storeDir, "omp-undo-redo"), "in the way");
    expect(await new CheckpointOwnerRegistry().ensureInitialized(repository, git)).toBe("legacy");
    expect(await logged("owner-lease-publish-failed")).toHaveLength(1);

    const path = join(root, "missing", "file");
    expect(await writeExclusive(path, "")).toBe(false);
    expect(await logged("exclusive-write-failed")).toEqual([
      expect.objectContaining({ path, error: expect.stringContaining("ENOENT") }),
    ]);
  });

  it("goes on after a gc or a retention sweep that throws", async () => {
    const queue = new GcQueue(noRunner);
    expect(await queue.schedule(repository)).toBe(true);
    expect(await queue.schedule(repository, runCaptureGc)).toBe(true);
    const failed = expect.objectContaining({
      storeDir: repository.storeDir,
      error: expect.stringContaining("no runner"),
    });
    expect(await logged("gc-failed")).toEqual([failed, failed]);

    const services = createServices({
      // Names the store's workspace, then gives the sweep no runner for the store.
      gitRunnerFactory: (_cwd, env) =>
        env
          ? noRunner()
          : async () => ({ stdout: `core.worktree\n${root}\0`, stderr: "", code: 0 }),
    });
    services.privateRetentionSweep = Promise.resolve();
    await resweepRetention(services);
    expect(await logged("retention-resweep-failed")).toEqual([
      expect.objectContaining({ error: expect.stringContaining("no runner") }),
    ]);
  });
});
