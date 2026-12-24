import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { ensurePrivateGitRepository } from "../../src/store/private-store.js";
import type { GitRunner } from "../../src/types.js";
import ompUndoRedo, { type OmpUndoRedoDependencies } from "../../src/index.js";
import {
  context,
  FakeExtensionApi,
  gitRepository,
  makeRepository,
  rmRetry,
  seedLooseObjects,
  type TestContext,
} from "../helpers/index.js";
import { storeRootDirectory, checkpointNamespace } from "../../src/infra/paths.js";
import {
  privateRepositoryPath,
  STORE_HOST_KEY,
  STORE_VOLUME_KEY,
  volumeOf,
} from "../../src/store/setup.js";
import { evictStalePrivateRepos } from "../../src/store/maintenance/eviction.js";
import { localHostIdentity, localStoreHost } from "../../src/store/host-identity.js";
import {
  deleteRefsBatched,
  gcPendingPath,
  historyRefPrefix,
  releaseRefs,
} from "../../src/store/refs.js";
import { removeStaleGitLocks } from "../../src/store/maintenance/gc.js";
import { withStoreLock } from "../../src/store/maintenance/lock.js";
import { sweepOrphanTempIndexes } from "../../src/store/maintenance/temp-sweep.js";
import { IndexLeasePool } from "../../src/snapshot/index-leases.js";

const testStoreRoot = join(tmpdir(), `omp-undo-redo-gc-store-${process.pid}`);
process.env.OMP_UNDO_REDO_STORE_DIR = testStoreRoot;

afterAll(async () => {
  await rm(testStoreRoot, { recursive: true, force: true });
});

/** Isolated store per test: sweeps and background gcs from other instances
 *  can then never race this file's assertions on the repos directory. */
async function withHermeticStore(run: (reposDir: string) => Promise<void>): Promise<void> {
  const store = join(
    tmpdir(),
    `omp-undo-redo-store-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const previousStore = process.env.OMP_UNDO_REDO_STORE_DIR;
  process.env.OMP_UNDO_REDO_STORE_DIR = store;
  try {
    await run(join(store, "repos"));
  } finally {
    if (previousStore === undefined) delete process.env.OMP_UNDO_REDO_STORE_DIR;
    else process.env.OMP_UNDO_REDO_STORE_DIR = previousStore;
    // Detached shutdown housekeeping can still hold the store open on Windows.
    // shortcut: a shutdown gc that outlives this rm recreates a commit-graph-only
    // store dir (a few KB leaked). registry.ts discards the runShutdownHousekeeping
    // promise; expose it via a dependency hook and await it here if %TEMP% must stay clean.
    await rmRetry(store, 10);
  }
}

/** Backdates a whole repo past the 24h eviction idle cutoff: lastActivityMs
 *  also reads the owner leases and heartbeats under `omp-undo-redo/`. A sweep
 *  still running may rename the repo away meanwhile, which is not an error.
 *  Not `readdir`'s `recursive`: a store lock released during the listing fails
 *  all of it, and nothing would be backdated. */
async function backdateRepo(directory: string): Promise<void> {
  const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const child of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, child.name);
    if (child.isDirectory()) await backdateRepo(path);
    else await utimes(path, stale, stale).catch(() => undefined);
  }
  await utimes(directory, stale, stale).catch(() => undefined);
}

/** Polls until predicate holds or the window lapses (housekeeping runs
 *  detached from session_shutdown, so callers must wait). */
async function waitFor(predicate: () => Promise<boolean>, attempts = 50): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** Turns a fresh private-repo capture into the extension's housekeeping. */
async function runTurns(
  pi: FakeExtensionApi,
  ctx: TestContext,
  turns: number,
  tracked: string,
): Promise<void> {
  await pi.emit("session_start", ctx);
  for (let turn = 0; turn < turns; turn += 1) {
    ctx.leaf = `leaf${turn}`;
    await pi.emit("before_agent_start", ctx);
    await writeFile(join(ctx.cwd, tracked), `v${turn}\n`);
    await pi.emit("agent_end", ctx);
  }
}

describe("private-repo housekeeping", () => {
  it("runs a background git gc --auto on the private repo after a capture threshold", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-"));
    const commands: { args: string[]; gitDir?: string }[] = [];
    try {
      const pi = new FakeExtensionApi();
      const dependencies: OmpUndoRedoDependencies = {
        gitRunnerFactory: (cwd2: string, env?: Record<string, string>): GitRunner => {
          const inner = env ? createGitRunner(cwd2, { env }) : createGitRunner(cwd2);
          const wrapped: GitRunner = async (args, options) => {
            commands.push({ args, gitDir: env?.GIT_DIR });
            return inner(args, options);
          };
          return wrapped;
        },
      };
      ompUndoRedo(pi as never, dependencies);
      const ctx = context(cwd, "gc-session");
      // 20 turns = 20 before-captures → the 20-capture threshold schedules the
      // gc. (The after-captures run inside finalizeTurn, not beginCapture, so
      // they do not contribute to the counter.)
      await runTurns(pi, ctx, 20, "tracked.txt");
      const isAutoGc = ({ args }: { args: string[] }) =>
        args.includes("gc") && args.includes("--auto");
      expect(await waitFor(async () => commands.some(isAutoGc), 900)).toBe(true);
      const auto = commands.find(isAutoGc);
      expect(auto?.args).toContain("--prune=1.hour.ago");
      // Regression: the threshold ran a full prune + gc, rewriting the whole
      // store every 20 captures. Captures alone must leave that to git.
      expect(
        commands.filter(
          ({ args, gitDir }) =>
            gitDir === auto?.gitDir && (args[0] === "gc" || args[0] === "prune"),
        ),
      ).toEqual([]);
    } finally {
      await rmRetry(cwd);
    }
  }, 240_000);

  it("gcs a Git workspace's snapshot store, never the user's own repository", async () => {
    // Regression: `isPrivateRepository` used to answer "yes" for any repo in
    // the shared `privateRepositories` map — which caches the user's own repo
    // in Git mode — so 20 turns triggered `gc --prune=now` with GIT_DIR
    // pointing at the workspace's .git.
    const cwd = await makeRepository("omp-undo-redo-gc-usergit-");
    const gcs: { args: string[]; gitDir?: string }[] = [];
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: (cwd2: string, env?: Record<string, string>): GitRunner => {
          const inner = env ? createGitRunner(cwd2, { env }) : createGitRunner(cwd2);
          const wrapped: GitRunner = async (args, options) => {
            if (args[0] === "gc" || args[0] === "prune") gcs.push({ args, gitDir: env?.GIT_DIR });
            return inner(args, options);
          };
          wrapped.cwd = cwd2;
          if (env) wrapped.env = env;
          return wrapped;
        },
      });
      const ctx = context(cwd, "gc-usergit-session");
      await runTurns(pi, ctx, 20, "tracked.txt");
      const { storeDir, gitDir } = await gitRepository(cwd);
      // A Git-mode store gets its (pinned, full) gc only past git's own
      // `gc --auto` limits. The 20th capture's check may already have run,
      // so one more capture makes shutdown check the seeded store.
      await seedLooseObjects(storeDir);
      ctx.leaf = "leaf20";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "v20\n");
      await pi.emit("agent_end", ctx);
      await pi.emit("session_shutdown", ctx);
      // Shutdown housekeeping is detached, so a gc would appear after the
      // handler resolves (behind the eviction sweep): poll the recorded
      // commands, long enough for a loaded machine.
      expect(await waitFor(async () => gcs.some((gc) => gc.gitDir === storeDir), 900)).toBe(true);
      // Other stores under the shared root (earlier tests' repos) may be gc'd
      // by the retention sweep; the user's own repository never is.
      expect(gcs.some((gc) => gc.gitDir === gitDir)).toBe(false);
      // Shared by every process in the repository: never `--prune=now` (gc)
      // or `--expire=now` (prune).
      for (const gc of gcs) expect(gc.args.at(-1)).toMatch(/=1\.hour\.ago$/);
    } finally {
      await rmRetry(cwd);
    }
  }, 240_000);

  it("renames repos of vanished workspaces to recoverable trash, then purges aged trash", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-"));
    try {
      await withHermeticStore(async (reposDir) => {
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(cwd, "evict-session");
        await runTurns(pi, ctx, 1, "tracked.txt");
        // runTurns' agent_end awaits finalize, so the private repo exists
        // deterministically the moment the turn completes.
        expect(await readdir(reposDir)).toHaveLength(1);
        // The workspace disappears. Shutdown beats the session's heartbeat
        // and lease, so the 24h idle cutoff runs from there: backdate every
        // mtime past it afterwards, then let a fresh boot sweep decide.
        await rmRetry(cwd);
        const [repoEntry] = await readdir(reposDir);
        const gitDir = join(reposDir, repoEntry);
        await pi.emit("session_shutdown", ctx);
        await backdateRepo(gitDir);
        ompUndoRedo(new FakeExtensionApi() as never, {});
        let trash = "";
        expect(
          await waitFor(async () => {
            const entries = await readdir(reposDir);
            trash = entries.find((name) => /\.evicted-\d+$/.test(name)) ?? "";
            return trash !== "" && !entries.some((name) => name.endsWith(".git"));
          }),
        ).toBe(true);
        // Eviction renames instead of deleting: history stays recoverable.
        expect(trash).toMatch(/\.evicted-\d+$/);
        await readFile(join(reposDir, trash, "config"), "utf8");

        // Trash aged past retention is purged by the next boot sweep.
        const agedName = trash.replace(
          /(\.evicted-)\d+$/,
          (_m, prefix: string) => `${prefix}${Date.now() - 8 * 24 * 60 * 60 * 1000}`,
        );
        await rename(join(reposDir, trash), join(reposDir, agedName));
        ompUndoRedo(new FakeExtensionApi() as never, {});
        expect(await waitFor(async () => (await readdir(reposDir)).length === 0)).toBe(true);
      });
    } finally {
      await rmRetry(cwd);
    }
  });

  it("evicts the repo of a vanished workspace whose setup was abandoned after git init", async () => {
    // A crash between `git init` and the config calls left HEAD without
    // `core.worktree`, the only way the sweep learns a store's workspace, and
    // later launches trusted the store as it was: it was skipped forever.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-abandoned-"));
    try {
      await withHermeticStore(async (reposDir) => {
        const gitDir = privateRepositoryPath(storeRootDirectory(), cwd);
        await mkdir(reposDir, { recursive: true });
        const init = await createGitRunner(cwd, { env: { GIT_DIR: gitDir } })(["init", "-q"]);
        expect(init.code).toBe(0);
        // Quiet for a day: HEAD and config both, as a crashed launch leaves them.
        await backdateRepo(gitDir);

        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(cwd, "evict-abandoned-session");
        await runTurns(pi, ctx, 1, "tracked.txt");
        await rmRetry(cwd);
        await pi.emit("session_shutdown", ctx);
        await backdateRepo(gitDir);
        ompUndoRedo(new FakeExtensionApi() as never, {});
        expect(
          await waitFor(async () =>
            (await readdir(reposDir)).some((name) => /\.evicted-\d+$/.test(name)),
          ),
        ).toBe(true);
      });
    } finally {
      await rmRetry(cwd);
    }
  });

  it("evicts an unfinished, ref-less store whose workspace never relaunched, keeping one with refs", async () => {
    // No launch ever repairs a store whose workspace is gone, and without a
    // setup marker the sweep had no source to stat: it was skipped forever.
    await withHermeticStore(async (reposDir) => {
      const empty = privateRepositoryPath(storeRootDirectory(), join(tmpdir(), "omp-gone-empty"));
      const withRefs = privateRepositoryPath(storeRootDirectory(), join(tmpdir(), "omp-gone-refs"));
      await mkdir(reposDir, { recursive: true });
      for (const gitDir of [empty, withRefs]) {
        const init = await createGitRunner(reposDir, { env: { GIT_DIR: gitDir } })(["init", "-q"]);
        expect(init.code).toBe(0);
      }
      // Unfinished Git-mode stores are usable, so one may already hold snapshots.
      await mkdir(join(withRefs, "refs", "omp-undo-redo"), { recursive: true });
      await writeFile(join(withRefs, "refs", "omp-undo-redo", "x"), `${"0".repeat(40)}\n`);
      await backdateRepo(empty);
      await backdateRepo(withRefs);

      ompUndoRedo(new FakeExtensionApi() as never, {});
      expect(
        await waitFor(async () =>
          (await readdir(reposDir)).some((name) => name.startsWith(`${basename(empty)}.evicted-`)),
        ),
      ).toBe(true);
      expect(await readdir(reposDir)).toContain(basename(withRefs));
    });
  });

  it("boot housekeeping deletes nothing at the store root outside repos/", async () => {
    // The store root may be a user-chosen directory, and it still holds the
    // pre-1.6 layout (plaintext workspace copies) on stores upgraded from 1.5.x.
    await withHermeticStore(async (reposDir) => {
      const root = storeRootDirectory();
      const stale = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const foreign = ["blobs", "trees", "journals", "history", "git-indexes", "notes"];
      for (const name of foreign) {
        await mkdir(join(root, name), { recursive: true });
        await writeFile(join(root, name, "item.txt"), "user data");
        await utimes(join(root, name, "item.txt"), stale, stale);
        await utimes(join(root, name), stale, stale);
      }
      await writeFile(join(root, "notes.txt"), "user data");
      await utimes(join(root, "notes.txt"), stale, stale);
      // Aged trash and an aged orphan temp index: their removal proves the boot
      // sweep and the sweeps boot defers by 2 s both ran.
      const trash = join(reposDir, `x.git.evicted-${Date.now() - 8 * 24 * 60 * 60 * 1000}`);
      await mkdir(trash, { recursive: true });
      const orphan = await mkdtemp(join(tmpdir(), "omp-undo-redo-index-root-guard-"));
      await utimes(orphan, stale, stale);

      ompUndoRedo(new FakeExtensionApi() as never, {});
      expect(await waitFor(async () => (await readdir(reposDir)).length === 0, 100)).toBe(true);
      expect(
        await waitFor(
          () =>
            stat(orphan).then(
              () => false,
              () => true,
            ),
          100,
        ),
      ).toBe(true);

      expect((await readdir(root)).sort()).toEqual([...foreign, "notes.txt", "repos"].sort());
      for (const name of foreign) {
        expect(await readFile(join(root, name, "item.txt"), "utf8")).toBe("user data");
      }
    });
  }, 30000);

  it("temp sweep spares index leases, idle or in use, once their pool touched them", async () => {
    const pool = new IndexLeasePool();
    const stale = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    const leases = await Promise.all(
      ["idle", "in-use"].map(async (key) => {
        const directory = await mkdtemp(join(tmpdir(), `omp-undo-redo-index-${key}-lease-`));
        const lease = { directory, indexPath: join(directory, "index"), baseTree: "0".repeat(40) };
        pool.markLeaseInUse(lease, key);
        return lease;
      }),
    );
    try {
      await pool.returnLeaseToPool(leases[0]);
      for (const { directory } of leases) await utimes(directory, stale, stale);
      await pool.touchLeases();
      for (const { directory } of leases) {
        expect((await stat(directory)).mtimeMs).toBeGreaterThan(stale.getTime());
      }
      await sweepOrphanTempIndexes();
      for (const { directory } of leases) expect((await stat(directory)).isDirectory()).toBe(true);
    } finally {
      pool.dispose();
      await Promise.all(
        leases.map(({ directory }) => rm(directory, { recursive: true, force: true })),
      );
    }
  });

  it("keeps a freshly captured repo even when its workspace has vanished", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-fresh-"));
    try {
      await withHermeticStore(async (reposDir) => {
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(cwd, "evict-fresh-session");
        await runTurns(pi, ctx, 1, "tracked.txt");
        await rmRetry(cwd);
        // No backdating: captured seconds ago, so the 24h idle cutoff must
        // keep the repo in place across the shutdown sweep. Wait out a full
        // would-be eviction window (re-stat delay + rename retries) before
        // asserting that nothing was renamed.
        const [repoEntry] = await readdir(reposDir);
        await pi.emit("session_shutdown", ctx);
        const changed = await waitFor(
          async () => (await readdir(reposDir)).join(",") !== repoEntry,
          30,
        );
        expect(changed).toBe(false);
        expect(await readdir(reposDir)).toEqual([repoEntry]);
      });
    } finally {
      await rmRetry(cwd);
    }
  });

  it("skips a recently used store without starting git", async () => {
    // Every eviction branch needs an idle repo, so a fresh store must not pay
    // the per-store git spawn that reads its source, even with that source gone.
    await withHermeticStore(async (reposDir) => {
      const repoEntry = `${"d".repeat(64)}.git`;
      const gitDir = join(reposDir, repoEntry);
      await mkdir(gitDir, { recursive: true });
      await createGitRunner(reposDir)([
        "config",
        "--file",
        join(gitDir, "config"),
        "core.worktree",
        join(tmpdir(), `omp-undo-redo-gone-${randomUUID()}`),
      ]);
      const gitRunnerFactory = vi.fn((cwd: string, env?: Record<string, string>) =>
        createGitRunner(cwd, env ? { env } : undefined),
      );
      await evictStalePrivateRepos(gitRunnerFactory, () => false);
      expect(gitRunnerFactory).not.toHaveBeenCalled();
      expect(await readdir(reposDir)).toEqual([repoEntry]);
    });
  });

  it("evicts a repo whose gc.pid is crash debris older than the idle cutoff", async () => {
    await withHermeticStore(async (reposDir) => {
      // Fabricate a minimal abandoned repo: the sweep consumes only the
      // <hash>.git layout, config's worktree pointer, and mtimes. No
      // session is involved, so no background gc can race the assertion.
      const worktreeParent = await mkdtemp(join(tmpdir(), "omp-undo-redo-stalegc-ws-"));
      try {
        const repoEntry = `${"f".repeat(64)}.git`;
        const gitDir = join(reposDir, repoEntry);
        await mkdir(gitDir, { recursive: true });
        await createGitRunner(reposDir)([
          "config",
          "--file",
          join(gitDir, "config"),
          "core.worktree",
          join(worktreeParent, "project"),
        ]);
        await writeFile(join(gitDir, "gc.pid"), "999999\n");
        await backdateRepo(gitDir);
        ompUndoRedo(new FakeExtensionApi() as never, {});
        let trash = "";
        expect(
          await waitFor(async () => {
            const entries = await readdir(reposDir);
            trash = entries.find((name) => /\.evicted-\d+$/.test(name)) ?? "";
            return trash !== "";
          }),
        ).toBe(true);
        // Renamed intact: contents stay recoverable.
        await readFile(join(reposDir, trash, "config"), "utf8");
      } finally {
        await rm(worktreeParent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  it("leaves boot eviction to the main session's copy, not a subagent's", async () => {
    await withHermeticStore(async (reposDir) => {
      const worktreeParent = await mkdtemp(join(tmpdir(), "omp-undo-redo-subagent-boot-ws-"));
      try {
        const repoEntry = `${"e".repeat(64)}.git`;
        const gitDir = join(reposDir, repoEntry);
        await mkdir(gitDir, { recursive: true });
        await createGitRunner(reposDir)([
          "config",
          "--file",
          join(gitDir, "config"),
          "core.worktree",
          join(worktreeParent, "project"),
        ]);
        await backdateRepo(gitDir);
        const evicted = async (): Promise<boolean> =>
          !(await readdir(reposDir)).includes(repoEntry);

        const subagent = new FakeExtensionApi();
        ompUndoRedo(subagent as never, {});
        await subagent.emit(
          "session_start",
          Object.assign(context(worktreeParent, "boot-subagent"), {
            agent: { kind: "sub" as const },
          }),
        );
        // Past the boot fallback, by which an unidentified copy has swept.
        // Real time: the fallback is a real timer and the sweep runs git.
        expect(await waitFor(evicted, 30)).toBe(false);

        ompUndoRedo(new FakeExtensionApi() as never, {});
        expect(await waitFor(evicted)).toBe(true);
      } finally {
        await rm(worktreeParent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  it("keeps a repo whose live workspace path git quotes in config", async () => {
    // Regression: git writes `worktree = "C:\\…\\C# proj"` for values with
    // `#`/`;`; a raw regex kept quotes and escapes, stat hit ENOENT, and an
    // idle repo of a live workspace was evicted.
    await withHermeticStore(async (reposDir) => {
      const parent = await mkdtemp(join(tmpdir(), "omp-undo-redo-quoted-ws-"));
      try {
        const worktree = join(parent, "C# proj; 2");
        await mkdir(worktree);
        const repoEntry = `${"e".repeat(64)}.git`;
        const gitDir = join(reposDir, repoEntry);
        await mkdir(gitDir, { recursive: true });
        await createGitRunner(reposDir)([
          "config",
          "--file",
          join(gitDir, "config"),
          "core.worktree",
          worktree,
        ]);
        expect(await readFile(join(gitDir, "config"), "utf8")).toContain('"');
        await backdateRepo(gitDir);
        ompUndoRedo(new FakeExtensionApi() as never, {});
        const changed = await waitFor(
          async () => (await readdir(reposDir)).join(",") !== repoEntry,
          30,
        );
        expect(changed).toBe(false);
      } finally {
        await rm(parent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  /** An idle store named `entry` whose config holds `entries`. Swept
   *  directly: no session can race the assertion. */
  async function idleStore(
    reposDir: string,
    entry: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ): Promise<string> {
    const gitDir = join(reposDir, entry);
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(gitDir, "config"), "");
    for (const [key, value] of entries) {
      await createGitRunner(reposDir)(["config", "--file", join(gitDir, "config"), key, value]);
    }
    await backdateRepo(gitDir);
    return gitDir;
  }

  /** Sweeps once; returns which of `entries` were evicted. */
  async function sweep(reposDir: string, entries: string[]): Promise<Record<string, boolean>> {
    await evictStalePrivateRepos(
      (cwd, env) => createGitRunner(cwd, env ? { env } : undefined),
      () => false,
    );
    const left = await readdir(reposDir);
    return Object.fromEntries(
      entries.map((entry) => [entry, left.some((name) => name.startsWith(`${entry}.evicted-`))]),
    );
  }

  it("evicts an idle store only on the machine that stamped it, on every branch", async () => {
    // A store root shared between machines (NFS/SMB home, WSL and Windows):
    // a workspace missing here may be live on the machine that uses the store.
    const local = await localStoreHost();
    const { id } = await localHostIdentity();
    expect(local).not.toBeNull();
    // A shared home shares the host-id file: only the hostname differs.
    const sharedHome = createHash("sha256").update(`${id}\0not-${hostname()}`).digest("hex");
    const foreign = createHash("sha256").update(randomUUID()).digest("hex");
    await withHermeticStore(async (reposDir) => {
      const parent = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-host-"));
      try {
        const gone = join(parent, "gone");
        // `gone` was one level below `parent`, on its volume.
        const [dev, levels] = (await volumeOf(parent))!.split(":").map(Number);
        const goneVolume = `${dev}:${levels + 1}`;
        // A refused workspace (a filesystem root) and an unfinished setup
        // are evicted on idleness alone, without a source check.
        const root = parse(parent).root;
        const stores: Record<string, Array<[string, string]>> = {};
        for (const [name, host] of [
          ["mine", local!],
          ["foreign", foreign],
          ["sharedHome", sharedHome],
        ] as const) {
          stores[`${name}-gone`] = [
            [STORE_HOST_KEY, host],
            [STORE_VOLUME_KEY, goneVolume],
            ["core.worktree", gone],
          ];
          stores[`${name}-refused`] = [
            [STORE_HOST_KEY, host],
            ["core.worktree", root],
          ];
          stores[`${name}-unfinished`] = [[STORE_HOST_KEY, host]];
        }
        // Stamped by this version but its volume unreadable at setup: an
        // unplugged drive cannot be told from a deleted source.
        stores["mine-noVolume"] = [
          [STORE_HOST_KEY, local!],
          ["core.worktree", gone],
        ];
        const entries = Object.keys(stores).map((name) => `${name}.git`);
        for (const [name, config] of Object.entries(stores)) {
          await idleStore(reposDir, `${name}.git`, config);
        }
        const evicted = await sweep(reposDir, entries);
        expect(evicted).toEqual(
          Object.fromEntries(
            entries.map((entry) => [
              entry,
              entry.startsWith("mine-") && entry !== "mine-noVolume.git",
            ]),
          ),
        );
      } finally {
        await rm(parent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  it.each([
    ["an owner lease", ["omp-undo-redo", "owners"], `${randomUUID()}.json`],
    ["a session heartbeat", ["omp-undo-redo", "history"], ".active.abc"],
  ])("keeps an idle store with %s that beat recently", async (_, dirs, file) => {
    // Leases and heartbeats beat two levels down, under the store root's
    // direct children, and are the only writes of an owner taking no turns.
    await withHermeticStore(async (reposDir) => {
      const parent = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-lease-"));
      try {
        const entry = `${"c".repeat(64)}.git`;
        const gitDir = await idleStore(reposDir, entry, [["core.worktree", join(parent, "gone")]]);
        const beat = join(gitDir, ...dirs, file);
        await mkdir(dirname(beat), { recursive: true });
        await writeFile(beat, "{}");
        // Everything else, its directories included, stays a day old.
        await backdateRepo(gitDir);
        const now = new Date();
        await utimes(beat, now, now);
        expect(await sweep(reposDir, [entry])).toEqual({ [entry]: false });
      } finally {
        await rm(parent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  it("evicts an idle store whose source is gone from its volume, not one whose volume is away", async () => {
    await withHermeticStore(async (reposDir) => {
      const parent = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-volume-"));
      try {
        const deleted = join(parent, "deleted");
        await mkdir(deleted);
        const volume = await volumeOf(deleted);
        expect(volume).toMatch(/^\d+:\d+$/);
        await rm(deleted, { recursive: true });
        const [dev, levels] = volume!.split(":").map(Number);
        // An unmounted mount point: `mnt` is the recorded mount root, but it is
        // now an empty directory on its parent's device.
        await mkdir(join(parent, "mnt"));
        const stores: Record<string, Array<[string, string]>> = {
          deleted: [
            ["core.worktree", deleted],
            [STORE_VOLUME_KEY, volume!],
          ],
          unmounted: [
            ["core.worktree", join(parent, "mnt", "proj")],
            [STORE_VOLUME_KEY, `${dev}:1`],
          ],
          // Another volume under the recorded root: on Windows the device is
          // the volume serial (a reused drive letter); POSIX does not compare.
          otherVolume: [
            ["core.worktree", join(parent, "other")],
            [STORE_VOLUME_KEY, `${dev + 1}:${levels}`],
          ],
        };
        for (const [name, config] of Object.entries(stores)) {
          await idleStore(reposDir, `${name}.git`, config);
        }
        expect(await sweep(reposDir, ["deleted.git", "unmounted.git", "otherVolume.git"])).toEqual({
          "deleted.git": true,
          "unmounted.git": false,
          "otherVolume.git": process.platform !== "win32",
        });
      } finally {
        await rm(parent, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  });

  it.runIf(process.platform === "win32")(
    "keeps an idle store set up before volumes were recorded on a missing drive or a POSIX path",
    async () => {
      // `stat("Q:\\proj")` reads ENOENT when Q: is unplugged, not just gone;
      // `/home/u/proj` (a WSL store) resolves against the current drive.
      let drive = "";
      for (const letter of "ZYXWVUTSRQPONMLKJIHG") {
        const missing = await stat(`${letter}:\\`).then(
          () => false,
          () => true,
        );
        if (missing) {
          drive = letter;
          break;
        }
      }
      expect(drive).not.toBe("");
      await withHermeticStore(async (reposDir) => {
        await idleStore(reposDir, "drive.git", [["core.worktree", `${drive}:\\proj`]]);
        await idleStore(reposDir, "posix.git", [["core.worktree", "/home/omp-gone/proj"]]);
        expect(await sweep(reposDir, ["drive.git", "posix.git"])).toEqual({
          "drive.git": false,
          "posix.git": false,
        });
      });
    },
  );

  it("evicts an idle private store an earlier version made for the home directory", async () => {
    await withHermeticStore(async (reposDir) => {
      const home = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-home-"));
      const links = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-link-"));
      const current = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-current-"));
      try {
        const repository = await ensurePrivateGitRepository(
          (cwd2, env) => createGitRunner(cwd2, env ? { env } : undefined),
          home,
          join(reposDir, ".."),
        );
        if (!repository) throw new Error("private repo init failed");
        // A non-canonical spelling of home, as v1.5.0/v1.5.1 could store one
        // (8.3 short name); a junction needs no privilege on Windows.
        const link = join(links, "home");
        await symlink(home, link, "junction");
        await createGitRunner(reposDir)([
          "config",
          "--file",
          join(repository.gitDir, "config"),
          "core.worktree",
          link,
        ]);
        const repoEntry = basename(repository.gitDir);
        await backdateRepo(repository.gitDir);
        vi.stubEnv("HOME", home);
        vi.stubEnv("USERPROFILE", home);
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(current, "evict-home-session");
        await pi.emit("session_start", ctx);
        await pi.emit("session_shutdown", ctx);
        const evicted = await waitFor(async () => {
          const entries = await readdir(reposDir);
          return (
            !entries.includes(repoEntry) &&
            entries.some((entry) => entry.startsWith(`${repoEntry}.evicted-`))
          );
        });
        expect(evicted).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await rmRetry(links);
        await rmRetry(home);
        await rmRetry(current);
      }
    });
  });

  it("skips eviction while a gc.pid file marks the repo as in use", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-gcpid-"));
    try {
      await withHermeticStore(async (reposDir) => {
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(cwd, "evict-gcpid-session");
        await runTurns(pi, ctx, 1, "tracked.txt");
        await rmRetry(cwd);
        const [repoEntry] = await readdir(reposDir);
        const gitDir = join(reposDir, repoEntry);
        await backdateRepo(gitDir);
        await writeFile(join(gitDir, "gc.pid"), "999999\n");
        await pi.emit("session_shutdown", ctx);
        // Wait out the full would-be eviction window; the pidfile must have
        // kept the rename from ever happening.
        const kept = await waitFor(
          async () => (await readdir(reposDir)).join(",") !== repoEntry,
          30,
        ).then((changed) => !changed);
        expect(kept).toBe(true);
        expect(await readdir(reposDir)).toEqual([repoEntry]);
      });
    } finally {
      await rmRetry(cwd);
    }
  });

  it("evicts an idle store once maintenance released its lock, not while it is held", async () => {
    await withHermeticStore(async (reposDir) => {
      const gitDir = join(reposDir, `${"e".repeat(64)}.git`);
      await mkdir(join(gitDir, "objects", "info"), { recursive: true });
      await createGitRunner(reposDir)([
        "config",
        "--file",
        join(gitDir, "config"),
        "core.worktree",
        join(dirname(reposDir), "vanished"),
      ]);
      const factory = (cwd: string, env?: Record<string, string>) => createGitRunner(cwd, { env });
      await backdateRepo(gitDir);
      await withStoreLock(gitDir, () => evictStalePrivateRepos(factory, () => false));
      expect(await readdir(reposDir)).toEqual([basename(gitDir)]);

      // Not backdated again: a finished maintenance is no store activity.
      await evictStalePrivateRepos(factory, () => false);
      expect(await readdir(reposDir)).toEqual([expect.stringMatching(/\.git\.evicted-\d+$/)]);
    });
  });

  it("does not treat a statable workspace path as vanished", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-evict-file-"));
    try {
      await withHermeticStore(async (reposDir) => {
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(cwd, "evict-file-session");
        await runTurns(pi, ctx, 1, "tracked.txt");
        await rmRetry(cwd);
        const [repoEntry] = await readdir(reposDir);
        await backdateRepo(join(reposDir, repoEntry));
        // The path exists again — but as a file. stat succeeds, so nothing
        // may be read as "gone".
        await writeFile(cwd, "placeholder\n");
        await pi.emit("session_shutdown", ctx);
        const kept = await waitFor(
          async () => (await readdir(reposDir)).join(",") !== repoEntry,
          30,
        ).then((changed) => !changed);
        expect(kept).toBe(true);
        expect(await readdir(reposDir)).toEqual([repoEntry]);
      });
    } finally {
      await rmRetry(cwd);
    }
  });

  it("expires and prunes aged history in a private repo no session reopens", async () => {
    await withHermeticStore(async (reposDir) => {
      const dormant = await mkdtemp(join(tmpdir(), "omp-undo-redo-retention-dormant-"));
      const current = await mkdtemp(join(tmpdir(), "omp-undo-redo-retention-current-"));
      try {
        const repository = await ensurePrivateGitRepository(
          (cwd2, env) => createGitRunner(cwd2, env ? { env } : undefined),
          dormant,
          join(reposDir, ".."),
        );
        if (!repository) throw new Error("private repo init failed");
        const git = createGitRunner(dormant, { env: { GIT_DIR: repository.gitDir } });
        const out = async (args: string[], stdin?: string): Promise<string> =>
          (await git(args, stdin === undefined ? undefined : { stdin })).stdout.trim();
        const historyDir = join(repository.gitDir, "omp-undo-redo", "history");
        await mkdir(historyDir, { recursive: true });
        const seedSession = async (id: string, content: string, accessedAt: Date) => {
          const blob = await out(["hash-object", "-w", "--stdin"], content);
          const tree = await out(["mktree"], `100644 blob ${blob}\tsecret.env\n`);
          const commit = await out(
            ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", id],
            "",
          );
          const hash = checkpointNamespace(id);
          await git(["update-ref", `${historyRefPrefix(hash)}c1/before`, commit]);
          await writeFile(
            join(historyDir, `${hash}.json`),
            JSON.stringify({ lastAccessedAt: accessedAt.toISOString() }),
          );
          return { blob, prefix: historyRefPrefix(hash) };
        };
        const aged = await seedSession("aged", "SECRET=aged\n", new Date(Date.now() - 3 * 864e5));
        const live = await seedSession("live", "SECRET=live\n", new Date());
        // Snapshot objects are days old by the time their session expires.
        const old = new Date(Date.now() - 3 * 864e5);
        const objectsDir = join(repository.gitDir, "objects");
        for (const fanout of await readdir(objectsDir)) {
          if (!/^[0-9a-f]{2}$/.test(fanout)) continue;
          for (const name of await readdir(join(objectsDir, fanout))) {
            await utimes(join(objectsDir, fanout, name), old, old);
          }
        }
        // Unreferenced and fresh: what an in-flight capture has written.
        const inFlight = await out(["hash-object", "-w", "--stdin"], "SECRET=in-flight\n");
        const exists = async (object: string) => (await git(["cat-file", "-e", object])).code === 0;
        // Killed gits left these behind: the sweep must clear them first, or
        // the aged session's ref deletion fails on them.
        const lockAge = new Date(Date.now() - 31 * 60 * 1000);
        for (const name of ["packed-refs.lock", `${aged.prefix}c1/before.lock`]) {
          const staleLock = join(repository.gitDir, name);
          await writeFile(staleLock, "");
          await utimes(staleLock, lockAge, lockAge);
        }

        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(current, "retention-current-session");
        await pi.emit("session_start", ctx);
        expect(await waitFor(async () => !(await exists(aged.blob)), 150)).toBe(true);
        expect(await out(["for-each-ref", aged.prefix])).toBe("");
        expect(await out(["for-each-ref", live.prefix])).not.toBe("");
        expect(await exists(live.blob)).toBe(true);
        expect(await exists(inFlight)).toBe(true);
        await pi.emit("session_shutdown", ctx);
      } finally {
        await rmRetry(dormant);
        await rmRetry(current);
      }
    });
  }, 60000);

  it("reclaims packed garbage whose gc an earlier process never ran", async () => {
    // Regression: gc ran only on in-process triggers (capture threshold,
    // shutdown, an expiry that deleted refs), so packed objects orphaned by a
    // process that exited before its gc stayed forever: `git prune` never
    // touches packs (1.12 GiB in a store with zero refs on one machine).
    await withHermeticStore(async (reposDir) => {
      const orphaned = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-orphaned-"));
      const released = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-released-"));
      const killed = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-claimed-"));
      const current = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-missed-current-"));
      try {
        const seed = async (workspace: string, contents: string[]) => {
          const repository = await ensurePrivateGitRepository(
            (cwd2, env) => createGitRunner(cwd2, env ? { env } : undefined),
            workspace,
            join(reposDir, ".."),
          );
          if (!repository) throw new Error("private repo init failed");
          const git = createGitRunner(workspace, { env: { GIT_DIR: repository.gitDir } });
          const refs = [];
          for (const [index, content] of contents.entries()) {
            const blob = (await git(["hash-object", "-w", "--stdin"], { stdin: content })).stdout;
            const ref = `refs/test/${index}`;
            await git(["update-ref", ref, blob.trim()]);
            refs.push({ repository, ref, expectedHash: blob.trim() });
          }
          // Packed while referenced, and older than the prune window.
          await git(["gc", "-q"]);
          const packDir = join(repository.gitDir, "objects", "pack");
          const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
          for (const name of await readdir(packDir)) await utimes(join(packDir, name), old, old);
          const exists = async (object: string) =>
            (await git(["cat-file", "-e", object])).code === 0;
          return { repository, git, refs, exists };
        };
        // Orphaned before stores were marked: no refs, no mark, no cruft pack.
        const a = await seed(orphaned, ["SECRET=orphaned\n"]);
        await a.git(["update-ref", "-d", a.refs[0].ref]);
        // Released through the extension, whose process then exited.
        const b = await seed(released, ["SECRET=released\n", "SECRET=live\n"]);
        expect(await releaseRefs(() => b.git, [b.refs[0]])).toBe(true);
        const mark = gcPendingPath(b.repository.storeDir);
        await expect(stat(mark)).resolves.toBeDefined();
        // Released, then its gc claimed the mark and was killed; a later
        // release marked the store again.
        const c = await seed(killed, ["SECRET=killed\n", "SECRET=kept\n"]);
        expect(await releaseRefs(() => c.git, [c.refs[0]])).toBe(true);
        const markC = gcPendingPath(c.repository.storeDir);
        const claim = `${markC}.running`;
        await rename(markC, claim);
        await writeFile(markC, "");

        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {});
        const ctx = context(current, "gc-missed-session");
        await pi.emit("session_start", ctx);
        expect(await waitFor(async () => !(await a.exists(a.refs[0].expectedHash)), 150)).toBe(
          true,
        );
        expect(await waitFor(async () => !(await b.exists(b.refs[0].expectedHash)), 150)).toBe(
          true,
        );
        expect(await b.exists(b.refs[1].expectedHash)).toBe(true);
        expect(await waitFor(async () => !(await c.exists(c.refs[0].expectedHash)), 150)).toBe(
          true,
        );
        expect(await c.exists(c.refs[1].expectedHash)).toBe(true);
        // A finished gc drops its claim: the next boot does not gc again.
        const gone = async (path: string) => (await stat(path).catch(() => null)) === null;
        expect(
          await waitFor(async () => (await gone(`${mark}.running`)) && (await gone(claim))),
        ).toBe(true);
        await expect(stat(mark)).rejects.toMatchObject({ code: "ENOENT" });
        // Never claimed over a leftover claim: the next boot gcs again.
        await expect(stat(markC)).resolves.toBeDefined();
        await pi.emit("session_shutdown", ctx);
      } finally {
        await rmRetry(orphaned);
        await rmRetry(released);
        await rmRetry(killed);
        await rmRetry(current);
      }
    });
  }, 60000);

  it("runs the retention sweep's gcs one at a time, never concurrently", async () => {
    // Regression: every expired store's gc was detached on its own, so a boot
    // sweep over many stores started one full repack per store at once.
    await withHermeticStore(async (reposDir) => {
      const workspaces = await Promise.all(
        [0, 1, 2, 3].map(() => mkdtemp(join(tmpdir(), "omp-undo-redo-gc-serial-"))),
      );
      try {
        const seeded = new Set<string>();
        for (const workspace of workspaces.slice(0, 3)) {
          const repository = await ensurePrivateGitRepository(
            (cwd2, env) => createGitRunner(cwd2, env ? { env } : undefined),
            workspace,
            join(reposDir, ".."),
          );
          if (!repository) throw new Error("private repo init failed");
          // A cruft-pack marker alone makes the sweep schedule this store's gc.
          const packDir = join(repository.gitDir, "objects", "pack");
          await mkdir(packDir, { recursive: true });
          await writeFile(join(packDir, "pack-cruft.mtimes"), "");
          // Basename: the sweep's GIT_DIR may spell the root differently (8.3).
          seeded.add(basename(repository.gitDir));
        }
        // Every gc is held until the sweep has started expiring every seeded
        // store. The sweep expires stores in turn and schedules each gc before
        // moving on, so by then every gc but the last is scheduled: unserialized
        // they would all be inside the runner at once.
        const expiring = new Set<string>();
        const allExpiring = Promise.withResolvers<void>();
        const allFinished = Promise.withResolvers<void>();
        let running = 0;
        let maxRunning = 0;
        let finished = 0;
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {
          gitRunnerFactory: (cwd2: string, env?: Record<string, string>): GitRunner => {
            const inner = env ? createGitRunner(cwd2, { env }) : createGitRunner(cwd2);
            const store = env?.GIT_DIR ? basename(env.GIT_DIR) : "";
            const wrapped: GitRunner = async (args, options) => {
              if (args[0] !== "gc") {
                if (seeded.has(store)) expiring.add(store);
                if (expiring.size === seeded.size) allExpiring.resolve();
                return inner(args, options);
              }
              running += 1;
              maxRunning = Math.max(maxRunning, running);
              try {
                await allExpiring.promise;
                return await inner(args, options);
              } finally {
                running -= 1;
                finished += 1;
                if (finished === seeded.size) allFinished.resolve();
              }
            };
            wrapped.cwd = cwd2;
            if (env) wrapped.env = env;
            return wrapped;
          },
        });
        const ctx = context(workspaces[3], "gc-serial-session");
        await pi.emit("session_start", ctx);
        await allFinished.promise;
        expect(maxRunning).toBe(1);
        await pi.emit("session_shutdown", ctx);
      } finally {
        for (const workspace of workspaces) await rmRetry(workspace);
      }
    });
  }, 60000);

  it("reclaims a store whose gc never finishes", async () => {
    // Regression (#101): gc prunes only after its repack, and a repack that
    // outruns the ceiling is hard-killed. Every attempt then left a
    // multi-GB tmp_pack_* behind (456 GB on one machine) and expired
    // snapshots were never deleted.
    await withHermeticStore(async (reposDir) => {
      const dormant = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-killed-"));
      const current = await mkdtemp(join(tmpdir(), "omp-undo-redo-gc-killed-current-"));
      try {
        const repository = await ensurePrivateGitRepository(
          (cwd2, env) => createGitRunner(cwd2, env ? { env } : undefined),
          dormant,
          join(reposDir, ".."),
        );
        if (!repository) throw new Error("private repo init failed");
        const git = createGitRunner(dormant, { env: { GIT_DIR: repository.gitDir } });
        const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const expired = (
          await git(["hash-object", "-w", "--stdin"], { stdin: "SECRET=expired\n" })
        ).stdout.trim();
        const objects = join(repository.gitDir, "objects");
        await utimes(join(objects, expired.slice(0, 2), expired.slice(2)), old, old);
        const packDir = join(objects, "pack");
        await mkdir(packDir, { recursive: true });
        // Git creates temp packs read-only; on Windows that blocks a plain unlink.
        const deadTemp = join(packDir, "tmp_pack_dead");
        await writeFile(deadTemp, "x");
        await chmod(deadTemp, 0o444);
        await utimes(deadTemp, old, old);
        // Another process's gc, still writing.
        const liveTemp = join(packDir, "tmp_pack_live");
        await writeFile(liveTemp, "x");
        // A cruft-pack marker alone makes the sweep schedule this store's gc.
        await writeFile(join(packDir, "pack-cruft.mtimes"), "");

        let gcs = 0;
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, {
          gitRunnerFactory: (cwd2: string, env?: Record<string, string>): GitRunner => {
            const inner = env ? createGitRunner(cwd2, { env }) : createGitRunner(cwd2);
            const wrapped: GitRunner = async (args, options) => {
              if (args[0] !== "gc") return inner(args, options);
              gcs += 1;
              return { stdout: "", stderr: "", code: 1, error: "timeout" };
            };
            wrapped.cwd = cwd2;
            if (env) wrapped.env = env;
            return wrapped;
          },
        });
        const ctx = context(current, "gc-killed-session");
        await pi.emit("session_start", ctx);
        expect(await waitFor(async () => gcs > 0, 150)).toBe(true);
        expect((await git(["cat-file", "-e", expired])).code).not.toBe(0);
        await expect(stat(deadTemp)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(stat(liveTemp)).resolves.toBeDefined();
        await pi.emit("session_shutdown", ctx);
      } finally {
        await rmRetry(dormant);
        await rmRetry(current);
      }
    });
  }, 60000);
});

describe("stale git locks", () => {
  /** A bare store holding `count` refs; `packed` of them packed, the rest loose. */
  async function seedRefs(count: number, packed = 0) {
    const gitDir = await mkdtemp(join(tmpdir(), "omp-undo-redo-packed-lock-"));
    const base = createGitRunner(tmpdir(), { env: { GIT_DIR: gitDir } });
    const counter = { spawns: 0 };
    const git: GitRunner = (args, options) => {
      if (args[0] === "update-ref") counter.spawns += 1;
      return base(args, options);
    };
    await base(["init", "--bare", "-q", gitDir]);
    const tree = (await base(["mktree"], { stdin: "" })).stdout.trim();
    const commit = (
      await base(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "m"])
    ).stdout.trim();
    const refs = Array.from({ length: count }, (_, index) => ({
      ref: `refs/omp-undo-redo/r${index}`,
      expectedHash: commit,
    }));
    const create = (slice: typeof refs) =>
      base(["update-ref", "--stdin"], {
        stdin: `${slice.map(({ ref }) => `create ${ref} ${commit}`).join("\n")}\n`,
      });
    if (packed > 0) {
      await create(refs.slice(0, packed));
      await base(["pack-refs", "--all"]);
    }
    if (packed < count) await create(refs.slice(packed));
    const remaining = async () =>
      (await base(["for-each-ref", "--format=%(refname)", "refs/omp-undo-redo/"])).stdout
        .split("\n")
        .filter(Boolean)
        .sort();
    return { gitDir, git, refs, counter, remaining };
  }

  it("fails a blocked deletion in one spawn, and the sweep's cleanup unblocks it", async () => {
    // A gc killed in pack-refs leaves packed-refs.lock: every deletion then
    // failed, after 2N−1 halving spawns of ~1 s each.
    const { gitDir, git, refs, counter, remaining } = await seedRefs(8);
    try {
      const lock = join(gitDir, "packed-refs.lock");
      await writeFile(lock, "");

      expect(await deleteRefsBatched(git, refs)).toBe("failed");
      expect(counter.spawns).toBe(1);
      // A lock as young as a live pack-refs' is kept.
      await removeStaleGitLocks(gitDir);
      await expect(stat(lock)).resolves.toBeDefined();
      const old = new Date(Date.now() - 31 * 60 * 1000);
      await utimes(lock, old, old);
      await removeStaleGitLocks(gitDir);
      await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await deleteRefsBatched(git, refs)).toBe("ok");
      expect(await remaining()).toEqual([]);
    } finally {
      await rmRetry(gitDir);
    }
  }, 30000);

  it.each([
    ["packed-refs.new", ["update-ref", "-d", "refs/omp-undo-redo/r0"]],
    ["refs/omp-undo-redo/r0.lock", ["update-ref", "-d", "refs/omp-undo-redo/r0"]],
    ["gc.pid.lock", ["gc", "-q"]],
    ["objects/info/commit-graph.lock", ["gc", "-q"]],
  ])(
    "clears a leftover %s once it is old, which unblocks git %j",
    async (name, blocked) => {
      const { gitDir, git, remaining } = await seedRefs(1, 1);
      try {
        const lock = join(gitDir, name);
        await writeFile(lock, "");
        expect((await git(blocked)).code).not.toBe(0);
        // As young as a live git's: kept.
        await removeStaleGitLocks(gitDir);
        await expect(stat(lock)).resolves.toBeDefined();
        const old = new Date(Date.now() - 31 * 60 * 1000);
        await utimes(lock, old, old);
        await removeStaleGitLocks(gitDir);
        await expect(stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
        // Only the lock went, not the ref.
        expect(await remaining()).toEqual(["refs/omp-undo-redo/r0"]);
        expect((await git(blocked)).code).toBe(0);
      } finally {
        await rmRetry(gitDir);
      }
    },
    30000,
  );

  it("still halves around a single ref's own lock", async () => {
    // `<ref>.lock'` also ends in `.lock'`: it must not skip the halving that
    // isolates that one ref, or it would block its whole batch.
    const { gitDir, git, refs, remaining } = await seedRefs(4);
    try {
      await writeFile(join(gitDir, "refs", "omp-undo-redo", "r2.lock"), "");
      expect(await deleteRefsBatched(git, refs)).toBe("failed");
      expect(await remaining()).toEqual(["refs/omp-undo-redo/r2"]);
    } finally {
      await rmRetry(gitDir);
    }
  }, 30000);

  it("drops refs another process already deleted instead of halving to singles", async () => {
    // Two processes cleaning the same refs: the slower one's batch failed on
    // every missing ref and halved down to ~2N spawns.
    const { gitDir, git, refs, counter, remaining } = await seedRefs(8);
    try {
      const gone = refs.slice(0, 6);
      await git(["update-ref", "--stdin"], {
        stdin: `${gone.map(({ ref, expectedHash }) => `delete ${ref} ${expectedHash}`).join("\n")}\n`,
      });
      counter.spawns = 0;
      expect(await deleteRefsBatched(git, refs)).toBe("ok");
      // The failed batch, then one batch of the two survivors.
      expect(counter.spawns).toBe(2);
      expect(await remaining()).toEqual([]);
      counter.spawns = 0;
      expect(await deleteRefsBatched(git, refs)).toBe("ok");
      expect(counter.spawns).toBe(1);
    } finally {
      await rmRetry(gitDir);
    }
  }, 30000);

  it("hands every ref to the loose-ref fallback when the lock is held", async () => {
    // releaseRefs' fallback unlinks loose refs; packed ones need git and wait.
    const { gitDir, git, refs, counter, remaining } = await seedRefs(6, 2);
    try {
      await writeFile(join(gitDir, "packed-refs.lock"), "");
      const repository = { worktree: gitDir, gitDir, commonDir: gitDir, storeDir: gitDir };
      const released = await releaseRefs(
        () => git,
        refs.map((ref) => ({ repository, ...ref })),
      );
      expect(released).toBe(false);
      expect(counter.spawns).toBe(1);
      expect(await remaining()).toEqual(["refs/omp-undo-redo/r0", "refs/omp-undo-redo/r1"]);
    } finally {
      await rmRetry(gitDir);
    }
  }, 30000);
});
