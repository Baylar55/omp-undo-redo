import type * as Fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { historyDirectory } from "../../src/history/layout.js";
import { checkpointNamespace } from "../../src/infra/paths.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { expireRepository } from "../../src/session/housekeeping.js";
import { createServices } from "../../src/session/services.js";
import { evictStalePrivateRepos } from "../../src/store/maintenance/eviction.js";
import { GcQueue } from "../../src/store/maintenance/gc.js";
import { maintenanceLockPath, withStoreLock } from "../../src/store/maintenance/lock.js";
import { ensurePrivateGitRepository } from "../../src/store/private-store.js";
import { gcPendingPath, historyRefPrefix } from "../../src/store/refs.js";
import type { GitRepository, GitRunner } from "../../src/types.js";
import { rmRetry } from "../helpers/index.js";

type Step = (call: () => Promise<unknown>) => Promise<unknown>;
/** Each replaces one call: the next preparation of a lock, and the next delete
 *  of a holder's file. */
const next = vi.hoisted(() => ({
  prepare: undefined as Step | undefined,
  remove: undefined as Step | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    mkdir: ((...args: Parameters<typeof actual.mkdir>) => {
      const { prepare } = next;
      if (!prepare || !String(args[0]).includes("maintenance.lock.")) return actual.mkdir(...args);
      next.prepare = undefined;
      return prepare(() => actual.mkdir(...args));
    }) as typeof actual.mkdir,
    rm: ((...args: Parameters<typeof actual.rm>) => {
      const { remove } = next;
      if (!remove || !String(args[0]).includes(`maintenance.lock${sep}`)) return actual.rm(...args);
      next.remove = undefined;
      return remove(() => actual.rm(...args));
    }) as typeof actual.rm,
  };
});

/** No process has this pid (liveness.test.ts uses the same one). */
const DEAD_PID = 2 ** 31 - 4;
const HOUR_MS = 60 * 60 * 1000;

let storeDir: string;
let lock: string;
let repository: GitRepository;

beforeEach(async () => {
  storeDir = await mkdtemp(join(tmpdir(), "omp-undo-redo-lock-"));
  lock = maintenanceLockPath(storeDir);
  await mkdir(dirname(lock), { recursive: true });
  repository = { worktree: storeDir, gitDir: storeDir, commonDir: storeDir, storeDir };
});

afterEach(async () => {
  next.prepare = undefined;
  next.remove = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rmRetry(storeDir);
});

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Whether the store could be maintained now. */
async function runs(): Promise<boolean> {
  let ran = false;
  const reported = await withStoreLock(storeDir, async () => {
    ran = true;
  });
  expect(reported).toBe(ran);
  return ran;
}

/** Makes the lock's holder look `ageMs` old. */
async function ageLock(ageMs: number): Promise<void> {
  const [holder] = await readdir(lock);
  const at = new Date(Date.now() - ageMs);
  await utimes(join(lock, holder), at, at);
}

/** Leaves a lock as this process writes it, with `change` applied. */
async function leaveLock(change: Record<string, unknown>, ageMs = 0): Promise<void> {
  let contents = "";
  await withStoreLock(storeDir, async () => {
    const [holder] = await readdir(lock);
    contents = await readFile(join(lock, holder), "utf8");
  });
  await mkdir(lock);
  await writeFile(join(lock, "holder"), JSON.stringify({ ...JSON.parse(contents), ...change }));
  await ageLock(ageMs);
}

interface Holder {
  /** Releases the store; whether it was this holder's to maintain. */
  finish: () => Promise<boolean>;
}

/** Resolves once another holder maintains the store, until its `finish`. */
async function anotherHolder(): Promise<Holder> {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const ran = withStoreLock(storeDir, () => {
    entered.resolve();
    return gate.promise;
  });
  await entered.promise;
  return {
    finish: () => {
      gate.resolve();
      return ran;
    },
  };
}

it("two queues never maintain one store at once, from the pin to the end of the gc", async () => {
  const commands: string[] = [];
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const queue = (name: string) =>
    new GcQueue(() => async (args) => {
      commands.push(`${name} ${args[0]}`);
      if (name === "first") {
        reached.resolve();
        await gate.promise;
      }
      return { stdout: "", stderr: "", code: 0 };
    });
  const second = queue("second");

  const first = queue("first").schedule(repository);
  await reached.promise;
  expect(await second.schedule(repository)).toBe(false);
  expect(commands).toEqual(["first prune"]);
  gate.resolve();
  expect(await first).toBe(true);

  expect(await second.schedule(repository)).toBe(true);
  expect(commands).toEqual(["first prune", "first gc", "second prune", "second gc"]);
  expect(await exists(lock)).toBe(false);
});

it.each([
  ["a killed process of this machine", { pid: DEAD_PID }, 0, true],
  ["a running process", { pid: process.pid }, 0, false],
  ["a recycled pid, long past any gc", { pid: process.pid }, 3 * HOUR_MS, true],
  ["another machine or container", { pid: DEAD_PID, processTable: "elsewhere" }, 0, false],
  ["another machine, long ago", { pid: DEAD_PID, processTable: "elsewhere" }, 3 * HOUR_MS, true],
  ["a holder that could not name itself", { pid: DEAD_PID, processTable: null }, 0, false],
  ["a clock that ran ahead", { pid: process.pid }, -3 * HOUR_MS, true],
])("a lock left by %s", async (_holder, change, ageMs, free) => {
  await leaveLock(change, ageMs);
  expect(await runs()).toBe(free);
  // Released after a takeover, left alone otherwise.
  expect(await readdir(dirname(lock))).toEqual(free ? [] : [basename(lock)]);
});

it.each([3, -3])("a clock %i hours off the store's does not end a remote lock", async (hours) => {
  await leaveLock({ processTable: "elsewhere" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + hours * HOUR_MS);
  expect(await runs()).toBe(false);
});

it("a holder past its time does not release the lock of the one that replaced it", async () => {
  let other: Holder | undefined;
  await withStoreLock(storeDir, async () => {
    await ageLock(3 * HOUR_MS);
    other = await anotherHolder();
  });
  expect(await runs()).toBe(false);
  expect(await other?.finish()).toBe(true);
  expect(await runs()).toBe(true);
});

it("a cleanup of a dead holder that comes late does not hit the next holder", async () => {
  await leaveLock({ pid: DEAD_PID });
  let other: Holder | undefined;
  next.remove = async (remove) => {
    other = await anotherHolder();
    return remove();
  };
  expect(await runs()).toBe(false);
  expect(await runs()).toBe(false);
  expect(await other?.finish()).toBe(true);
  expect(await readdir(dirname(lock))).toEqual([]);
});

it("a full disk does not stop maintenance, unless another process is at it", async () => {
  const full: Step = async (prepare) => {
    await prepare();
    throw Object.assign(new Error("probe"), { code: "ENOSPC" });
  };
  next.prepare = full;
  expect(await runs()).toBe(true);
  expect(await readdir(dirname(lock))).toEqual([]);

  const other = await anotherHolder();
  next.prepare = full;
  expect(await runs()).toBe(false);
  expect(await other.finish()).toBe(true);
});

it.each(["EACCES", "EPERM", "EROFS", "EIO", "EMFILE"])(
  "a store whose lock fails with %s is skipped, not maintained without one",
  async (code) => {
    next.prepare = () => Promise.reject(Object.assign(new Error("probe"), { code }));
    expect(await runs()).toBe(false);
  },
);

it("a job that rejects does not stall the queue behind it", async () => {
  const queue = new GcQueue(() => () => Promise.reject(new Error("no git expected")));
  const failed = queue.schedule(repository, () => Promise.reject(new Error("failed")));
  const next = queue.schedule(repository, () => Promise.resolve());
  await expect(failed).rejects.toThrow("failed");
  expect(await next).toBe(true);
});

it("eviction keeps a store that came into use while its lock was being taken", async () => {
  vi.stubEnv("OMP_UNDO_REDO_STORE_DIR", storeDir);
  const store = join(storeDir, "repos", `${"a".repeat(64)}.git`);
  await mkdir(dirname(maintenanceLockPath(store)), { recursive: true });
  const factory = (cwd: string, env?: Record<string, string>) => createGitRunner(cwd, { env });
  const config = join(store, "config");
  await factory(storeDir)(["config", "--file", config, "core.worktree", join(storeDir, "gone")]);
  const idle = new Date(Date.now() - 25 * HOUR_MS);
  for (const path of [config, join(store, "objects"), store]) await utimes(path, idle, idle);

  let taken = false;
  next.prepare = async (prepare) => {
    taken = true;
    await writeFile(join(store, "COMMIT_EDITMSG"), "");
    return prepare();
  };
  await evictStalePrivateRepos(factory, () => false);
  expect(taken).toBe(true);
  expect(await readdir(dirname(store))).toEqual([basename(store)]);
});

it("a lock that does not say who holds it is held until it ages out", async () => {
  await mkdir(lock);
  await writeFile(join(lock, "holder"), "");
  expect(await runs()).toBe(false);
  await ageLock(3 * HOUR_MS);
  expect(await runs()).toBe(true);
});

it("hands a dead holder's lock to one of many that find it together", async () => {
  await leaveLock({ pid: DEAD_PID });
  // Whoever gets in stays until every other one was let in or turned away.
  const contenders = 12;
  const answered = Promise.withResolvers<void>();
  let answers = 0;
  const answer = () => {
    if (++answers === contenders) answered.resolve();
  };
  const results = await Promise.all(
    Array.from({ length: contenders }, async () => {
      const ran = await withStoreLock(storeDir, () => {
        answer();
        return answered.promise;
      });
      if (!ran) answer();
      return ran;
    }),
  );
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await readdir(dirname(lock))).toEqual([]);
});

it("an empty lock, left by a process killed while releasing it, is free", async () => {
  await mkdir(lock);
  expect(await runs()).toBe(true);
  expect(await exists(lock)).toBe(false);
});

it("releases the lock when the work throws", async () => {
  await expect(withStoreLock(storeDir, () => Promise.reject(new Error("failed")))).rejects.toThrow(
    "failed",
  );
  expect(await exists(lock)).toBe(false);
});

it("still runs when the lock cannot be written, without recreating a removed store", async () => {
  await rm(storeDir, { recursive: true });
  expect(await runs()).toBe(true);
  expect(await exists(storeDir)).toBe(false);
});

it("an expiry whose gc is skipped leaves the store marked for the next one", async () => {
  // The running gc claimed the mark, then listed the refs before they were
  // deleted; finishing, it drops its claim. Without a new mark nothing would
  // ever gc the expired snapshots.
  const workspace = await mkdtemp(join(tmpdir(), "omp-undo-redo-lock-ws-"));
  try {
    const repository = await ensurePrivateGitRepository(
      (cwd, env) => createGitRunner(cwd, { env }),
      workspace,
      storeDir,
    );
    if (!repository) throw new Error("private repo init failed");
    const inner = createGitRunner(workspace, { env: { GIT_DIR: repository.gitDir } });
    const mark = gcPendingPath(repository.storeDir);
    const git: GitRunner = async (args, options) => {
      const result = await inner(args, options);
      if (args[0] === "update-ref") await rm(mark);
      return result;
    };
    const hash = checkpointNamespace("aged");
    const ref = `${historyRefPrefix(hash)}c1/before`;
    const tree = (await inner(["mktree"], { stdin: "" })).stdout.trim();
    const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
    const commit = await inner([...identity, "commit-tree", tree, "-m", "aged"], { stdin: "" });
    await inner(["update-ref", ref, commit.stdout.trim()]);
    await mkdir(historyDirectory(repository), { recursive: true });
    await writeFile(
      join(historyDirectory(repository), `${hash}.json`),
      JSON.stringify({ lastAccessedAt: new Date(Date.now() - 72 * HOUR_MS).toISOString() }),
    );

    const services = createServices({});
    await withStoreLock(repository.storeDir, async () => {
      await expireRepository(services, repository, git);
      await Promise.all(services.housekeepingOperations);
    });

    expect((await inner(["for-each-ref"])).stdout).toBe("");
    expect(await exists(mark)).toBe(true);
  } finally {
    await rmRetry(workspace);
  }
});
