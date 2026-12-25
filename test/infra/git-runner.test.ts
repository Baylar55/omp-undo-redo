import { EventEmitter, once } from "node:events";
import type { spawn as Spawn } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitRunner, DEFAULT_TIMEOUT_MS } from "../../src/infra/git-runner.js";

async function runnerInTempRepo() {
  const cwd = await mkdtemp(join(tmpdir(), "omp-runner-test-"));
  const git = createGitRunner(cwd);
  await git(["init", "-q"]);
  return git;
}

class FakeGitChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  readonly signals: string[] = [];

  kill(signal = "SIGTERM"): boolean {
    this.signals.push(signal);
    return true;
  }
}

function runnerWithChild(child: FakeGitChild, terminationGraceMs = 50) {
  const spawnGit = (() => child) as unknown as typeof Spawn;
  return createGitRunner(".", { spawnGit, terminationGraceMs });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Git runner", () => {
  it("preserves ordinary Git failures", async () => {
    const git = await runnerInTempRepo();
    const result = await git(["show-ref", "--verify", "refs/heads/missing"]);
    expect(result.code).not.toBe(0);
    expect(result.error).toBeUndefined();
  });

  it("logs argv, exit code and stderr to <storeRoot>/debug.log only with OMP_UNDO_REDO_DEBUG=1", async () => {
    const storeRoot = await mkdtemp(join(tmpdir(), "omp-runner-debug-"));
    try {
      vi.stubEnv("OMP_UNDO_REDO_STORE_DIR", storeRoot);
      const git = await runnerInTempRepo();
      const log = join(storeRoot, "debug.log");
      expect(await stat(log).catch(() => null)).toBeNull();

      vi.stubEnv("OMP_UNDO_REDO_DEBUG", "1");
      await git(["show-ref", "--verify", "refs/heads/missing"], { env: { LC_ALL: "C" } });
      const entry = JSON.parse(await readFile(log, "utf8"));
      expect(entry).toMatchObject({
        pid: process.pid,
        cwd: git.cwd,
        args: ["show-ref", "--verify", "refs/heads/missing"],
        env: { LC_ALL: "C" },
        code: 128,
      });
      expect(entry.stderr).toContain("refs/heads/missing");
    } finally {
      await rm(storeRoot, { recursive: true, force: true });
    }
  });

  it("settles stdin commands after Git closes", async () => {
    const git = await runnerInTempRepo();
    const result = await git(["update-ref", "--stdin"], {
      stdin: "start\n",
      timeoutMs: 1_000,
    });
    expect(result.code).toBe(0);
    expect(result.error).toBeUndefined();
  });

  it("waits for close after timeout and force-kills after the grace period", async () => {
    vi.useFakeTimers();
    const child = new FakeGitChild();
    const resultPromise = runnerWithChild(child)(["update-ref", "--stdin"], {
      stdin: "start\n",
      timeoutMs: 100,
    });
    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(settled).toBe(false);

    child.emit("close", null);
    await expect(resultPromise).resolves.toMatchObject({ code: 1, error: "timeout" });
  });

  it("does not force-kill when close arrives during the grace period", async () => {
    vi.useFakeTimers();
    const child = new FakeGitChild();
    const resultPromise = runnerWithChild(child)(["update-ref", "--stdin"], {
      stdin: "",
      timeoutMs: 100,
    });

    await vi.advanceTimersByTimeAsync(100);
    child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(50);

    expect(child.signals).toEqual(["SIGTERM"]);
    await expect(resultPromise).resolves.toMatchObject({ code: 0, error: "timeout" });
  });

  it("flags a child a signal ended outside the runner as killed, not as exit 1", async () => {
    const child = new FakeGitChild();
    const resultPromise = runnerWithChild(child)(["diff", "--quiet"]);
    child.emit("close", null, "SIGKILL");
    await expect(resultPromise).resolves.toEqual({
      stdout: "",
      stderr: "",
      code: 1,
      error: "killed",
    });
  });

  it("settles once when error and close race after timeout", async () => {
    vi.useFakeTimers();
    const child = new FakeGitChild();
    const resultPromise = runnerWithChild(child)(["update-ref", "--stdin"], {
      stdin: "",
      timeoutMs: 100,
    });
    const observer = vi.fn();
    void resultPromise.then(observer);

    await vi.advanceTimersByTimeAsync(100);
    child.emit("error", new Error("terminated"));
    child.emit("close", 1);
    await resultPromise;

    expect(observer).toHaveBeenCalledTimes(1);
    await expect(resultPromise).resolves.toMatchObject({ error: "timeout" });
  });

  it("hands stdout to onStdout as it arrives instead of buffering it", async () => {
    const child = new FakeGitChild();
    const chunks: string[] = [];
    const resultPromise = runnerWithChild(child)(["ls-tree", "-r", "-z", "HEAD"], {
      onStdout: (chunk) => chunks.push(chunk),
    });
    child.stdout.write("100644 blob 1\ta\x00100644 bl");
    await new Promise((resolve) => setImmediate(resolve));
    // Delivered before the child has finished, not at close.
    expect(chunks.join("")).toBe("100644 blob 1\ta\x00100644 bl");
    child.stdout.end("ob 2\tb\0");
    await once(child.stdout, "end");
    child.emit("close", 0);

    await expect(resultPromise).resolves.toMatchObject({ code: 0, stdout: "" });
    expect(chunks.join("")).toBe("100644 blob 1\ta\x00100644 blob 2\tb\x00");
  });

  it("classifies synchronous spawn failure as unavailable", async () => {
    const spawnGit = (() => {
      throw new Error("missing");
    }) as unknown as typeof Spawn;
    const git = createGitRunner(".", { spawnGit });

    await expect(git(["update-ref", "--stdin"], { stdin: "" })).resolves.toMatchObject({
      code: 1,
      error: "unavailable",
    });
  });

  it("terminates a wedged child on the default deadline when no timeout is asked for", async () => {
    // Regression: capture/apply invocations pass no timeoutMs, so a child that
    // never exits left the capture promise unsettled for the process lifetime —
    // /undo and /redo answered "still being captured" forever and every later
    // turn skipped its capture.
    vi.useFakeTimers();
    const child = new FakeGitChild();
    const resultPromise = runnerWithChild(child)(["add", "-A"]);
    let settled = false;
    void resultPromise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(child.signals).toEqual([]);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(child.signals).toEqual(["SIGTERM"]);
    child.emit("close", null);
    await expect(resultPromise).resolves.toMatchObject({ code: 1, error: "timeout" });
  });

  it("settles a timed-out git whose descendants still hold its stdio", async () => {
    // Regression: on Windows `git` is a launcher that spawns the real git.exe;
    // killing only the launcher left the pipes open, so `close` never fired and
    // the timeout did nothing. The `!sleep` alias gives the same shape
    // everywhere: git -> sh -> sleep, with sleep inheriting stdout/stderr.
    const git = await runnerInTempRepo();
    const started = Date.now();
    const result = await git(["-c", "alias.wedge=!sleep 30", "wedge"], { timeoutMs: 300 });
    expect(result.error).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "kills the descendants of a timed-out git, not only git itself",
    async () => {
      // Regression: SIGTERM reached git alone, so a child git leaves running
      // when it dies (gc's repack) kept going. The alias shell's background
      // job stands in for that repack.
      const git = await runnerInTempRepo();
      const dir = await mkdtemp(join(tmpdir(), "omp-runner-orphan-"));
      try {
        const started = join(dir, "started");
        const done = join(dir, "done");
        const result = await git(
          ["-c", `alias.wedge=!(touch '${started}'; sleep 2; touch '${done}') & wait`, "wedge"],
          { timeoutMs: 1_000 },
        );
        expect(result.error).toBe("timeout");
        // Else a git too slow to reach the alias passes without an orphan.
        await expect(stat(started)).resolves.toBeDefined();
        // Real wait: the orphan is a separate OS process, out of fake timers'
        // reach; it would create `done` 2 s after it started.
        await sleep(2_000);
        await expect(stat(done)).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    10_000,
  );

  it.runIf(process.platform === "win32")(
    "never runs a git.exe from the working directory when the direct probe fails",
    async () => {
      // Spawning a bare `git` on Windows tries the child's cwd before PATH.
      // A bogus GIT_EXEC_PATH fails the direct git.exe probe, forcing the
      // launcher fallback that used to spawn `git` by name.
      const cwd = await mkdtemp(join(tmpdir(), "omp-runner-planted-"));
      try {
        await copyFile(
          join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe"),
          join(cwd, "git.exe"),
        );
        vi.stubEnv("GIT_EXEC_PATH", join(cwd, "missing-exec-path"));
        vi.resetModules();
        // Dynamic: the probe result is module state; a fresh instance must re-probe.
        const fresh = await import("../../src/infra/git-runner.js");
        const result = await fresh.createGitRunner(cwd)(["--version"]);
        expect(result.stdout).toMatch(/^git version /);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});
