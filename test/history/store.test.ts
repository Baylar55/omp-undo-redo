import { mkdtemp, rm } from "node:fs/promises";
import type * as Fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionHistoryStore } from "../../src/history/store.js";
import type { GitRepository, GitRunner, SessionOnlyCheckpoint } from "../../src/types.js";

// How many more times each read fails, as while another program holds the file.
const locked = vi.hoisted(() => ({ reads: 0, stats: 0, refs: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const busy = () => Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }));
  const history = (path: unknown) => /history[\\/][0-9a-f]{64}\.json$/.test(String(path));
  return {
    ...actual,
    stat: ((...args: Parameters<typeof actual.stat>) =>
      history(args[0]) && locked.stats-- > 0 ? busy() : actual.stat(...args)) as typeof actual.stat,
    readFile: ((...args: Parameters<typeof actual.readFile>) =>
      history(args[0]) && locked.reads-- > 0
        ? busy()
        : actual.readFile(...args)) as typeof actual.readFile,
  };
});

const git: GitRunner = async (args) =>
  args[0] === "for-each-ref" && locked.refs-- > 0
    ? { stdout: "", stderr: "fatal: couldn't read packed-refs: Permission denied", code: 128 }
    : { stdout: "", stderr: "", code: 0 };
const reader = {
  getLeafId: () => "r2",
  getBranch: () => ["r1", "r2"].map((id) => ({ id, parentId: null, type: "message" })),
  getEntry: (id: string) => ({ id, parentId: null, type: "message" }),
};
const turn = (parentLeafId: string | null, leafId: string): SessionOnlyCheckpoint => ({
  kind: "session",
  reason: "before_snapshot_failed",
  parentLeafId,
  leafId,
});

let repository: GitRepository;
const store = (sessionId: string) => new SessionHistoryStore(sessionId, repository, git);

beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "history-store-"));
  repository = { worktree: dir, gitDir: dir, commonDir: dir, storeDir: dir };
  Object.assign(locked, { reads: 0, stats: 0, refs: 0 });
  await store("session").save({ checkpoints: [turn(null, "r1")], currentIndex: 0 });
});

afterEach(() => rm(repository.storeDir, { recursive: true, force: true }));

it.each(["reads", "stats", "refs"] as const)(
  "loads and keeps saving when a brief lock fails the first %s",
  async (what) => {
    locked[what] = 2;
    const resumed = store("session");
    expect(await resumed.load(reader)).toEqual({
      status: "loaded",
      state: { checkpoints: [turn(null, "r1")], currentIndex: 0 },
    });
    const state = { checkpoints: [turn(null, "r1"), turn("r1", "r2")], currentIndex: 1 };
    await resumed.save(state);
    expect(await store("session").load(reader)).toEqual({ status: "loaded", state });
  },
);

it("adopts the history a session continues although a brief lock fails the first read", async () => {
  locked.reads = 2;
  expect(await store("continuation").load(reader, "session")).toEqual({
    status: "loaded",
    state: { checkpoints: [turn(null, "r1")], currentIndex: 0 },
  });
});

it("still refuses to overwrite a file that stays locked", async () => {
  locked.reads = Infinity;
  const resumed = store("session");
  expect(await resumed.load(reader)).toEqual({ status: "unavailable", reason: "unusable" });
  await expect(resumed.save({ checkpoints: [turn("r1", "r2")], currentIndex: 0 })).rejects.toThrow(
    "refusing to overwrite",
  );
});
