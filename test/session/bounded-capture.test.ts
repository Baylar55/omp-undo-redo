import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type * as Capture from "../../src/snapshot/capture.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import type { GitRunner } from "../../src/types.js";
import ompUndoRedo, { type OmpUndoRedoDependencies } from "../../src/index.js";
import {
  context,
  FakeExtensionApi,
  makeRepository,
  privateRefs,
  rmRetry,
  type TestContext,
  type TestEntry,
} from "../helpers/index.js";

const captureFailure = vi.hoisted(() => ({ armed: false }));
vi.mock("../../src/snapshot/capture.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Capture>();
  return {
    ...actual,
    prepareBeforeTurn: (...args: Parameters<typeof actual.prepareBeforeTurn>) =>
      captureFailure.armed
        ? Promise.reject(new Error("capture failed"))
        : actual.prepareBeforeTurn(...args),
  };
});

/** A runner factory whose git-add invocations take `delayMs` to complete.
 *  The returned waiter lets tests await an exact number of completed adds,
 *  so they never race wall-clock timers. */
function slowAddRunnerFactory(delayMs: number): {
  runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]>;
  waitForAdds: (n: number, timeoutMs?: number) => Promise<void>;
} {
  let count = 0;
  const listeners = new Set<() => void>();
  const waitForAdds = (n: number, timeoutMs = 5000): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (count >= n) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${n} git adds (saw ${count})`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
      check();
    });
  const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (
    cwd: string,
    env?: Record<string, string>,
  ): GitRunner => {
    const inner = env ? createGitRunner(cwd, { env }) : createGitRunner(cwd);
    const slow: GitRunner = async (args, options) => {
      if (args.includes("add")) {
        const result = await inner(args, options);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        count += 1;
        listeners.forEach((listener) => listener());
        return result;
      }
      return inner(args, options);
    };
    slow.cwd = cwd;
    return slow;
  };
  return { runner, waitForAdds };
}

/** Like `slowAddRunnerFactory`, but also slows the snapshot's post-add chain
 *  (`write-tree`/`commit-tree`/`update-ref`), so a capture stays in flight well
 *  past any handler deadline even after `waitForAdds(1)` has confirmed the
 *  before-snapshot content. Makes the deferred-finalize race deterministic. */
function raceRunnerFactory(delayMs: number): {
  runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]>;
  waitForAdds: (n: number, timeoutMs?: number) => Promise<void>;
} {
  let count = 0;
  const listeners = new Set<() => void>();
  const waitForAdds = (n: number, timeoutMs = 8000): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (count >= n) {
          cleanup();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${n} git adds (saw ${count})`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        listeners.delete(check);
      };
      listeners.add(check);
      check();
    });
  const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (
    cwd: string,
    env?: Record<string, string>,
  ): GitRunner => {
    const inner = env ? createGitRunner(cwd, { env }) : createGitRunner(cwd);
    const slow: GitRunner = async (args, options) => {
      if (args.includes("add")) {
        const result = await inner(args, options);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        count += 1;
        listeners.forEach((listener) => listener());
        return result;
      }
      if (["write-tree", "commit-tree", "update-ref", "rev-parse"].some((c) => args.includes(c))) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return inner(args, options);
      }
      return inner(args, options);
    };
    slow.cwd = cwd;
    return slow;
  };
  return { runner, waitForAdds };
}

describe("bounded capture lifecycle", () => {
  it("finalizes a turn whose before-capture overruns the handler deadline", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-bounded-"));
    const { runner, waitForAdds } = raceRunnerFactory(500);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
      const ctx = context(cwd, "bounded-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      // waitForAdds(1) confirms the before-snapshot captured the pre-turn
      // state (the add's inner already ran), so the turn's change lands
      // deterministically AFTER the snapshot regardless of load. The slowed
      // post-add chain keeps the capture in flight past the 200 ms handler
      // deadline, so the finalize defers.
      await waitForAdds(1);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      await waitForAdds(2);
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await pi.runCommand("undo", ctx);
        const message = ctx.ui.notifications.at(-1)?.message ?? "";
        if (
          message.includes("Nothing to undo") ||
          message.includes("still being captured") ||
          message.includes("still being finalized")
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        break;
      }
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
    } finally {
      await waitForAdds(2).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rmRetry(cwd);
    }
  });

  it("records a session-only boundary for a turn the in-flight-capture guard skipped", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-race-"));
    const { runner, waitForAdds } = raceRunnerFactory(500);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
      const ctx = context(cwd, "race-session");
      await pi.emit("session_start", ctx);
      // Turn N: pre-turn state "base". The before-capture's add runs
      // immediately; waitForAdds(1) confirms the snapshot content before the
      // turn changes the file. The slowed post-add chain keeps the capture in
      // flight well past the 200 ms handler deadline, so N's finalize defers.
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      ctx.leaf = "leafN";
      await pi.emit("before_agent_start", ctx);
      await waitForAdds(1);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      await pi.emit("agent_end", ctx);
      // Turn N+1 starts while N's capture is still settling. The in-flight
      // guard must skip a new capture so a slow workspace never stacks
      // overlapping `git add` runs.
      ctx.leaf = "leafN1";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "changed-again\n");
      await pi.emit("agent_end", ctx);
      await waitForAdds(2);
      // Only N's before + after adds exist — N+1's guarded turn added none.
      await expect(waitForAdds(3, 200)).rejects.toThrow("timed out");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      // Both turns must be navigable. N+1's boundary is session-only (its
      // capture was skipped), and recording it marks the file history as
      // gapped, so neither undo restores files: N's after-snapshot was taken
      // after N+1's edits, so restoring from it would revert two turns of file
      // changes while moving one session boundary.
      // Real-time polling is deliberate: finalizes settle on their own
      // schedule behind the handler deadline, with no observable signal.
      const messages: string[] = [];
      for (let undos = 0; undos < 2; undos += 1) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          await pi.runCommand("undo", ctx);
          const message = ctx.ui.notifications.at(-1)?.message ?? "";
          if (
            message.includes("Nothing to undo") ||
            message.includes("still being captured") ||
            message.includes("still being finalized")
          ) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            continue;
          }
          messages.push(message);
          break;
        }
      }
      expect(messages).toHaveLength(2);
      for (const message of messages) expect(message).toContain("files were not restored");
      // Two boundaries, no more: the third undo finds an empty history.
      await pi.runCommand("undo", ctx);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("Nothing to undo");
      expect(ctx.leaf).toBe("leafN");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("changed-again\n");
    } finally {
      await waitForAdds(2).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rmRetry(cwd);
    }
  });

  it("records a session-only boundary for a turn whose before-capture threw", async () => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "throwing-capture");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);
      captureFailure.armed = true;
      ctx.leaf = "p2";
      await pi.emit("before_agent_start", ctx);
      captureFailure.armed = false;
      await writeFile(join(cwd, "other.txt"), "turn 2\n");
      ctx.leaf = "r2";
      await pi.emit("agent_end", ctx);
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p2");
      expect(ctx.ui.notifications.at(-1)?.message).toContain("files were not restored");
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      captureFailure.armed = false;
      await rmRetry(cwd);
    }
  });

  it("keeps prompts steered into a run in that run's one checkpoint", async () => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "steered-run");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      // Run 1: a steering message makes the host emit before_agent_start
      // again inside the run; the run still ends with one agent_end.
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "run 1\n");
      ctx.leaf = "s1";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "other.txt"), "steered\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      // An automatic continuation (agent_start with no prompt of its own),
      // then steered: both belong to run 1's turn.
      await pi.emit("agent_start", ctx);
      ctx.leaf = "s2";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "run 2\n");
      ctx.leaf = "r2";
      await pi.emit("agent_end", ctx);
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await expect(readFile(join(cwd, "other.txt"), "utf8")).rejects.toThrow();
      await pi.runCommand("undo", ctx);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("Nothing to undo");
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("keeps an automatic retry's edits in the turn it continues", async () => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "retried-run");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "first\n");
      ctx.leaf = "e1";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "other.txt"), "retried\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await expect(readFile(join(cwd, "other.txt"), "utf8")).rejects.toThrow();
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it.each([
    ["the failed reply", "e1"],
    // Re-running failed tool calls, OMP first moves the leaf back to them.
    ["the tool calls it runs again", "a1"],
  ])("gives a manual /retry from %s a turn of its own", async (_, retryLeaf) => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "manual-retry");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      const files = () =>
        Promise.all(
          ["tracked.txt", "other.txt"].map((file) =>
            readFile(join(cwd, file), "utf8").catch(() => null),
          ),
        );
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "first\n");
      ctx.leaf = "e1";
      await pi.emit("agent_end", ctx);
      ctx.leaf = retryLeaf;
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "retried\n");
      // Steered into the retry: no turn of its own.
      ctx.leaf = "s1";
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "other.txt"), "steered\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);

      await pi.runCommand("undo", ctx);
      expect([ctx.leaf, ...(await files())]).toEqual([retryLeaf, "first\n", null]);
      await pi.runCommand("undo", ctx);
      expect([ctx.leaf, ...(await files())]).toEqual(["p1", "base\n", null]);
      await pi.runCommand("redo", ctx);
      expect([ctx.leaf, ...(await files())]).toEqual(["e1", "first\n", null]);
      await pi.runCommand("redo", ctx);
      expect([ctx.leaf, ...(await files())]).toEqual(["r1", "retried\n", "steered\n"]);
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("ends a turn whose scheduled continuation never started", async () => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "skipped-continuation");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "turn 1\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      // The retry was skipped; the user's next prompt is its own turn.
      ctx.leaf = "p2";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "other.txt"), "turn 2\n");
      ctx.leaf = "r2";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      // Its continuation is skipped too: /undo settles it first.
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p2");
      await expect(readFile(join(cwd, "other.txt"), "utf8")).rejects.toThrow();
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("turn 1\n");
      await pi.runCommand("undo", ctx);
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("bounds /undo's settle of a held turn by the capture deadline", async () => {
    const cwd = await makeRepository();
    const gate = Promise.withResolvers<void>();
    let parkAdds = false;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (parkAdds && args.includes("add")) await gate.promise;
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: runner,
        captureDeadlineMs: 200,
        // Unbounded, the settle would wait this out and fail the < 5 s check.
        finalizeDeadlineMs: 6_000,
      });
      const ctx = context(cwd, "slow-settle");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      // Waits for the before-snapshot, so only the after-snapshot is slow.
      await pi.emit("tool_call", ctx);
      await pi.emit("agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "turn 1\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      parkAdds = true;
      const started = Date.now();
      await pi.runCommand("undo", ctx);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("still being finalized");
      expect(ctx.leaf).toBe("r1");
      parkAdds = false;
      gate.resolve();
      await undoWhenSettled(pi, ctx);
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });

  /** git-add waits `delayMs` BEFORE reading the worktree, so a write landing
   *  in that window leaks into the snapshot (the slow-cold-capture case).
   *  Real delays: the race is between real git children and the handlers'
   *  wall-clock deadlines, which fake timers cannot drive. */
  function lateReadRunnerFactory(delayMs: number): {
    runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]>;
    adds: () => number;
    seeds: () => number;
  } {
    let count = 0;
    let seedCount = 0;
    const runner = (cwd: string, env?: Record<string, string>): GitRunner => {
      const inner = env ? createGitRunner(cwd, { env }) : createGitRunner(cwd);
      const slow: GitRunner = async (args, options) => {
        if (args.includes("read-tree")) seedCount += 1;
        if (!args.includes("add")) return inner(args, options);
        await sleep(delayMs);
        const result = await inner(args, options);
        count += 1;
        return result;
      };
      slow.cwd = cwd;
      return slow;
    };
    return { runner, adds: () => count, seeds: () => seedCount };
  }

  async function undoWhenSettled(pi: FakeExtensionApi, ctx: TestContext) {
    ctx.navigateTree = async (targetId) => {
      ctx.leaf = targetId;
      return { cancelled: false };
    };
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await pi.runCommand("undo", ctx);
      const message = ctx.ui.notifications.at(-1)?.message ?? "";
      if (!/Nothing to undo|still being captured|still being finalized/.test(message))
        return message;
      await sleep(100);
    }
    throw new Error("undo never settled");
  }

  it("holds the first tool call until an overrunning before-snapshot finishes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-late-"));
    const { runner, adds } = lateReadRunnerFactory(800);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: runner,
        captureDeadlineMs: 200,
        toolCallDeadlineMs: 10_000,
      });
      const ctx = context(cwd, "late-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      expect(adds()).toBe(0);
      await pi.emit("tool_call", ctx);
      expect(adds()).toBe(1);
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("records a session-only turn when a tool call outwaits the before-snapshot", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-late-"));
    const { runner, adds, seeds } = lateReadRunnerFactory(1_000);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: runner,
        captureDeadlineMs: 200,
        toolCallDeadlineMs: 200,
      });
      const ctx = context(cwd, "late-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      await pi.emit("tool_call", ctx);
      // The tool runs while git has not read the worktree yet.
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("files were not restored");
      expect(ctx.leaf).toBe("leaf");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("agent-edit\n");

      // The late snapshot's ref is dropped but its warmed index is kept: the
      // next turn reuses it instead of re-hashing the workspace from scratch.
      const seeded = seeds();
      expect(seeded).toBeGreaterThan(0);
      await pi.emit("before_agent_start", ctx);
      for (let attempt = 0; attempt < 50 && adds() < 2; attempt += 1) await sleep(100);
      expect(adds()).toBe(2);
      expect(seeds()).toBe(seeded);
      ctx.leaf = "turn-2";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("holds tool calls for the last snapshot when a prompt starts twice at one leaf", async () => {
    // OMP emits before_agent_start again when the prompt's base system prompt
    // changed meanwhile; a prompt aborted before its run and resent looks the
    // same. Unheld, the tools' edits would leak into the snapshot.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-late-"));
    const { runner, adds } = lateReadRunnerFactory(800);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 100 });
      const ctx = context(cwd, "late-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      await pi.emit("before_agent_start", ctx);
      expect(adds()).toBe(0);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      expect(adds()).toBe(2);
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      expect(ctx.leaf).toBe("leaf");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("takes a fresh, warm snapshot when a prompt is sent again after its first one finished", async () => {
    const cwd = await makeRepository();
    const { runner, adds, seeds } = lateReadRunnerFactory(0);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner });
      const ctx = context(cwd, "resent-session");
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      expect([adds(), seeds()]).toEqual([1, 1]);
      // Aborted before its run; the user edits a file, then sends it again.
      await writeFile(join(cwd, "mine.txt"), "user edit\n");
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      // Snapshotted again, but over the first one's index, not from scratch.
      expect([adds(), seeds()]).toEqual([2, 1]);
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      // Not the turn's edit: undo leaves it.
      await expect(readFile(join(cwd, "mine.txt"), "utf8")).resolves.toBe("user edit\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("keeps the user's edits when a prompt is sent again while its first snapshot runs", async () => {
    const cwd = await makeRepository();
    const { runner, adds, seeds } = lateReadRunnerFactory(0);
    const gate = Promise.withResolvers<void>();
    const parked = Promise.withResolvers<void>();
    let park = true;
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        captureDeadlineMs: 100,
        // Parks the first snapshot once it has read the worktree.
        gitRunnerFactory: (workCwd, env) => {
          const inner = runner(workCwd, env);
          const gated: GitRunner = async (args, options) => {
            if (park && args.includes("write-tree")) {
              park = false;
              parked.resolve();
              await gate.promise;
            }
            return inner(args, options);
          };
          gated.cwd = workCwd;
          return gated;
        },
      });
      const ctx = context(cwd, "resent-running-session");
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      await parked.promise;
      // Aborted before its run, twice; the user edits files before each resend.
      await writeFile(join(cwd, "mine.txt"), "user edit\n");
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "user edit\n");
      await pi.emit("before_agent_start", ctx);
      expect(adds()).toBe(1);
      gate.resolve();
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      // One more snapshot, not one per resend, over the first one's index.
      expect([adds(), seeds()]).toEqual([2, 1]);
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "turn";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("user edit\n");
      await expect(readFile(join(cwd, "mine.txt"), "utf8")).resolves.toBe("user edit\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });

  /** A turn whose before_agent_start hangs on the first git command, which
   *  resolves the repository (no session_start did). The host stops waiting
   *  for the handler after 30 s and runs the turn anyway. */
  async function hungStart(sessionId: string) {
    const cwd = await makeRepository("omp-undo-redo-hung-");
    const gate = Promise.withResolvers<void>();
    const parked = Promise.withResolvers<void>();
    let park = true;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (park) {
          park = false;
          parked.resolve();
          await gate.promise;
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    const pi = new FakeExtensionApi();
    ompUndoRedo(pi as never, { gitRunnerFactory: runner });
    const ctx = context(cwd, sessionId);
    ctx.leaf = "p1";
    const started = pi.emit("before_agent_start", ctx);
    await parked.promise;
    return { cwd, pi, ctx, started, release: gate.resolve };
  }

  /** A whole turn from leaf p2, then its undo: the hung start left nothing broken. */
  async function expectNextTurnUndoes(cwd: string, pi: FakeExtensionApi, ctx: TestContext) {
    ctx.leaf = "p2";
    const file = join(cwd, "tracked.txt");
    const before = await readFile(file, "utf8");
    await pi.emit("before_agent_start", ctx);
    await pi.emit("agent_start", ctx);
    await pi.emit("tool_call", ctx);
    await writeFile(file, "next turn\n");
    ctx.leaf = "r2";
    await pi.emit("agent_end", ctx);
    expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
    expect(ctx.leaf).toBe("p2");
    await expect(readFile(file, "utf8")).resolves.toBe(before);
  }

  it.each([
    ["ends", true],
    ["edits files", false],
  ])("records a turn that %s before its snapshot could start without files", async (_, ends) => {
    const { cwd, pi, ctx, started, release } = await hungStart("hung-turn");
    try {
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      ctx.leaf = "r1";
      const ended = ends ? pi.emit("agent_end", ctx) : undefined;
      release();
      await started;
      await (ended ?? pi.emit("agent_end", ctx));
      await expectNextTurnUndoes(cwd, pi, ctx);
      // Its own boundary, and no claim that its edit was reverted.
      expect(await undoWhenSettled(pi, ctx)).toContain("files were not restored");
      expect(ctx.leaf).toBe("p1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("agent-edit\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      release();
      await rmRetry(cwd);
    }
  });

  /** `/retry` re-running failed tool calls: the host waits for no `agent_start`
   *  handler, so the first tool call arrives while the turn is still opening. */
  async function replayedTool(toolCallDeadlineMs: number) {
    const cwd = await makeRepository("omp-undo-redo-replay-");
    const gate = Promise.withResolvers<void>();
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        await gate.promise;
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    const pi = new FakeExtensionApi();
    ompUndoRedo(pi as never, { gitRunnerFactory: runner, toolCallDeadlineMs });
    const ctx = context(cwd, "replayed-tool");
    ctx.leaf = "a1";
    const started = pi.emit("agent_start", ctx);
    const tool = pi.emit("tool_call", ctx);
    return { cwd, pi, ctx, started, tool, release: gate.resolve };
  }

  it("holds a retried tool call while the retry's turn is still opening", async () => {
    const { cwd, pi, ctx, started, tool, release } = await replayedTool(10_000);
    try {
      let ran = false;
      const edit = tool.then(async () => {
        ran = true;
        await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      });
      await sleep(50);
      expect(ran).toBe(false);
      release();
      await Promise.all([started, edit]);
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      expect(ctx.leaf).toBe("a1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      release();
      await rmRetry(cwd);
    }
  });

  it("records a retry without files when its tool call outwaits the opening", async () => {
    const { cwd, pi, ctx, started, tool, release } = await replayedTool(50);
    try {
      await tool;
      await writeFile(join(cwd, "tracked.txt"), "agent-edit\n");
      release();
      await started;
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);
      expect(await undoWhenSettled(pi, ctx)).toContain("files were not restored");
      expect(ctx.leaf).toBe("a1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("agent-edit\n");
      await pi.emit("session_shutdown", ctx);
    } finally {
      release();
      await rmRetry(cwd);
    }
  });

  it.each([
    ["the retry's own", "main" as const, "files were not restored", "retried\n"],
    ["a subagent's", "sub" as const, "file snapshot restored", null],
  ])("handles %s tool call before the retry's agent_start", async (_, kind, message, left) => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, `early-tool-${kind}`);
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      ctx.leaf = "e1";
      await pi.emit("agent_end", ctx);
      // The host held agent_start back behind a running handler, not the tool.
      await pi.emit("tool_call", Object.assign({}, ctx, { agent: { kind } }));
      await writeFile(join(cwd, "tracked.txt"), "early\n");
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "other.txt"), "retried\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);
      // The early edit is in the before-snapshot: never claimed as restored.
      expect(await undoWhenSettled(pi, ctx)).toContain(message);
      expect(ctx.leaf).toBe("e1");
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("early\n");
      expect(await readFile(join(cwd, "other.txt"), "utf8").catch(() => null)).toBe(left);
      // The next turn is not affected.
      await expectNextTurnUndoes(cwd, pi, ctx);
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  /** Two recorded turns (tracked.txt: base, one, two) and a runner that, once
   *  `park` ran, holds the next `git apply` that writes until `release`. */
  async function parkedRestore(deadlines: OmpUndoRedoDependencies) {
    const cwd = await makeRepository("omp-undo-redo-restore-");
    const gate = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    let armed = false;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (armed && args.includes("apply") && !args.includes("--check")) {
          writing.resolve();
          await gate.promise;
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      if (env) gated.env = env;
      return gated;
    };
    const pi = new FakeExtensionApi();
    ompUndoRedo(pi as never, { gitRunnerFactory: runner, ...deadlines });
    const ctx = context(cwd, "parked-restore");
    ctx.navigateTree = async (targetId) => {
      ctx.leaf = targetId;
      return { cancelled: false };
    };
    await pi.emit("session_start", ctx);
    for (const [turn, content] of ["one\n", "two\n"].entries()) {
      ctx.leaf = `p${turn + 1}`;
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "tracked.txt"), content);
      ctx.leaf = `r${turn + 1}`;
      await pi.emit("agent_end", ctx);
    }
    const files = () =>
      Promise.all(
        ["tracked.txt", "other.txt"].map((file) =>
          readFile(join(cwd, file), "utf8").catch(() => null),
        ),
      );
    const park = () => {
      armed = true;
    };
    return { cwd, pi, ctx, files, park, writing: writing.promise, release: gate.resolve };
  }

  it.each<
    [
      string,
      {
        command: "undo" | "redo";
        prompt?: false;
        refused?: true;
        restored: string;
        before: string;
        leaves?: [string, string];
      },
    ]
  >([
    [
      "a prompt sent during /undo",
      { command: "undo", restored: "one\n", before: "base\n", leaves: ["p2", "p1"] },
    ],
    [
      "a prompt sent during /redo",
      { command: "redo", restored: "two\n", before: "one\n", leaves: ["r2", "p2"] },
    ],
    // Pi moves no session with a prompt in flight: the undo puts its files back.
    [
      "a prompt that makes the host refuse the /undo",
      { command: "undo", refused: true, restored: "two\n", before: "one\n", leaves: ["r2", "p2"] },
    ],
    [
      "a retry during /undo",
      { command: "undo", prompt: false, restored: "one\n", before: "base\n" },
    ],
  ])(
    "starts %s from what the command leaves behind",
    async (_, { command, prompt = true, refused, restored, before, leaves }) => {
      const { cwd, pi, ctx, files, park, writing, release } = await parkedRestore({
        captureDeadlineMs: 100,
      });
      try {
        if (command === "redo") await undoWhenSettled(pi, ctx);
        // OMP delivers a navigation's events only after a running `agent_start`
        // handler: one waiting for the undo in turn would block both.
        let agentStarted: Promise<void> | undefined;
        ctx.navigateTree = async (targetId) => {
          await agentStarted;
          if (refused) throw new Error("Wait for the current response to finish");
          ctx.leaf = targetId;
          return { cancelled: false };
        };
        park();
        const running = pi.runCommand(command, ctx);
        await writing;
        let edited = false;
        const turn = (async () => {
          if (prompt) await pi.emit("before_agent_start", ctx);
          agentStarted = pi.emit("agent_start", ctx);
          await pi.emit("tool_call", ctx);
          edited = true;
          await writeFile(join(cwd, "other.txt"), "three\n");
        })();
        await sleep(1_000);
        expect(edited).toBe(false);
        release();
        await Promise.all([running, turn]);
        expect(await files()).toEqual([restored, "three\n"]);
        ctx.leaf = "r3";
        await pi.emit("agent_end", ctx);

        expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
        expect(await files()).toEqual([restored, null]);
        if (leaves) expect(ctx.leaf).toBe(leaves[0]);
        expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
        expect(await files()).toEqual([before, null]);
        if (leaves) expect(ctx.leaf).toBe(leaves[1]);
        await pi.emit("session_shutdown", ctx);
      } finally {
        release();
        await rmRetry(cwd);
      }
    },
  );

  it("starts a prompt where a second undo, asked for while it waited, lands", async () => {
    // Pi 0.73 reports idle while a prompt waits in `before_agent_start`.
    const { cwd, pi, ctx, files, park, writing, release } = await parkedRestore({});
    try {
      park();
      const first = pi.runCommand("undo", ctx);
      await writing;
      const started = pi.emit("before_agent_start", ctx);
      const second = pi.runCommand("undo", ctx);
      await sleep(200);
      release();
      await Promise.all([first, second, started]);
      expect(await files()).toEqual(["base\n", null]);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "other.txt"), "three\n");
      ctx.leaf = "r3";
      await pi.emit("agent_end", ctx);

      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      expect(await files()).toEqual(["base\n", null]);
      expect(ctx.leaf).toBe("p1");
      await pi.emit("session_shutdown", ctx);
    } finally {
      release();
      await rmRetry(cwd);
    }
  });

  it("records a turn without files when it outwaits the running undo", async () => {
    const { cwd, pi, ctx, files, park, writing, release } = await parkedRestore({
      toolCallDeadlineMs: 100,
    });
    try {
      park();
      const undo = pi.runCommand("undo", ctx);
      await writing;
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "other.txt"), "three\n");
      release();
      await undo;
      ctx.leaf = "r3";
      await pi.emit("agent_end", ctx);

      expect(await undoWhenSettled(pi, ctx)).toContain("files were not restored");
      expect(await files()).toEqual(["one\n", "three\n"]);
      expect(await undoWhenSettled(pi, ctx)).toContain("file snapshot restored");
      expect(await files()).toEqual(["base\n", "three\n"]);
      await pi.emit("session_shutdown", ctx);
    } finally {
      release();
      await rmRetry(cwd);
    }
  });

  it("records a turn once when its hung start also rebuilds the history", async () => {
    // The repository, unresolvable until now, resolves only after the host
    // moved on: the history rebuilt from the branch must stop where the turn
    // started, or it already holds the turn its agent_end records.
    const root = await makeRepository("omp-undo-redo-hung-");
    // Not the worktree root, where discovery falls back to reading `.git`.
    const cwd = join(root, "sub");
    await mkdir(cwd);
    const gate = Promise.withResolvers<void>();
    const parked = Promise.withResolvers<void>();
    let resolvable = false;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (args[0] !== "rev-parse") return inner(args, options);
        if (!resolvable) return { stdout: "", stderr: "fatal: dubious ownership", code: 128 };
        parked.resolve();
        await gate.promise;
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner });
      const ctx = context(cwd, "hung-rebuild");
      const entries: TestEntry[] = ["p1", "r1", "p2", "r2"].map((id, index, ids) => ({
        id,
        parentId: ids[index - 1] ?? null,
        type: "message",
        message: { role: id.startsWith("p") ? "user" : "assistant" },
      }));
      ctx.sessionManager.getBranch = (fromId = ctx.leaf) =>
        entries.slice(0, entries.findIndex((entry) => entry.id === fromId) + 1);
      ctx.sessionManager.getEntry = (id) => entries.find((entry) => entry.id === id);
      const undone: string[] = [];
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        undone.push(targetId);
        return { cancelled: false };
      };
      ctx.leaf = "p1";
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx);

      resolvable = true;
      ctx.leaf = "p2";
      const started = pi.emit("before_agent_start", ctx);
      await parked.promise;
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      ctx.leaf = "r2";
      gate.resolve();
      await started;
      await pi.emit("agent_end", ctx);
      for (let undos = 0; undos < 3; undos += 1) await pi.runCommand("undo", ctx);
      expect(undone).toEqual(["p2", "p1"]);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("Nothing to undo");
      await pi.emit("session_shutdown", ctx);
    } finally {
      gate.resolve();
      await rmRetry(root);
    }
  });

  it("captures nothing for a hung start the session was restarted or shut down under", async () => {
    for (const event of ["session_start", "session_shutdown"] as const) {
      const { cwd, pi, ctx, started, release } = await hungStart(`hung-${event}`);
      try {
        const dropped = pi.emit(event, ctx);
        release();
        await Promise.all([dropped, started]);
        expect(await privateRefs(cwd)).toEqual([]);
        if (event === "session_start") {
          await expectNextTurnUndoes(cwd, pi, ctx);
          await pi.emit("session_shutdown", ctx);
        }
      } finally {
        release();
        await rmRetry(cwd);
      }
    }
  });

  it("records a held turn once when several events and an undo end it together", async () => {
    const cwd = await makeRepository();
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never);
      const ctx = context(cwd, "ended-together");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      ctx.leaf = "p1";
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(cwd, "tracked.txt"), "one\n");
      ctx.leaf = "r1";
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      await Promise.all([
        pi.emit("agent_settled", ctx),
        pi.emit("session_before_tree", ctx),
        undoWhenSettled(pi, ctx),
      ]);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
      expect(ctx.leaf).toBe("p1");
      await pi.runCommand("undo", ctx);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("Nothing to undo");
      await pi.emit("session_shutdown", ctx);
    } finally {
      await rmRetry(cwd);
    }
  });

  it("warns instead of navigating while the before-capture is still in flight", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-bounded-"));
    const { runner, waitForAdds } = slowAddRunnerFactory(500);
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
      const ctx = context(cwd, "bounded-session");
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      await pi.runCommand("undo", ctx);
      const message = ctx.ui.notifications.at(-1)?.message ?? "";
      expect(message).toContain("still being captured");
    } finally {
      await waitForAdds(1).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rmRetry(cwd);
    }
  });

  it("keeps the synchronous path when the capture finishes within the deadline", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-bounded-"));
    // The first update-ref is the before-snapshot's: park it (after git wrote
    // the ref) so the capture is still in flight when agent_end starts.
    let updateRefCount = 0;
    let afterRefWritten = false;
    const { promise: beforeRefGate, resolve: releaseBeforeRef } = Promise.withResolvers<void>();
    const { promise: beforeRefParked, resolve: markBeforeRefParked } =
      Promise.withResolvers<void>();
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        const result = await inner(args, options);
        if (args.includes("omp-undo-redo: retain after checkpoint")) afterRefWritten = true;
        if (args[0] === "update-ref" && ++updateRefCount === 1) {
          markBeforeRefParked();
          await beforeRefGate;
        }
        return result;
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 500 });
      const ctx = context(cwd, "bounded-session");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      await beforeRefParked;
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "turn";
      const ended = pi.emit("agent_end", ctx);
      // Settle the capture inside agent_end's deadline, not before it: one
      // already complete would take the synchronous path at any deadline.
      // Real timer: agent_end's deadline is wall-clock and races this release.
      setTimeout(releaseBeforeRef, 50);
      await ended;
      // Synchronous path: agent_end returned only after the after-snapshot
      // wrote its ref. A deferred finalize would not have yet; undo alone
      // cannot tell, since it waits on a pending finalize itself.
      expect(afterRefWritten).toBe(true);
      await pi.runCommand("undo", ctx);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
      await expect(readFile(join(cwd, "tracked.txt"))).rejects.toThrow();
      await pi.runCommand("redo", ctx);
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("changed\n");
    } finally {
      releaseBeforeRef();
      await rmRetry(cwd);
    }
  });

  it("waits for an in-flight finalize instead of undoing an empty history", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-finalize-"));
    let releaseUpdateRef: (() => void) | undefined;
    const updateRefGate = new Promise<void>((resolve) => {
      releaseUpdateRef = resolve;
    });
    let updateRefCount = 0;
    let finalizeAtGate = false;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (args[0] === "update-ref") {
          updateRefCount += 1;
          // The second update-ref belongs to the turn's after-snapshot: park
          // finalizeTurn there so recordTurnEnd has not run yet.
          if (updateRefCount >= 2) {
            finalizeAtGate = true;
            await updateRefGate;
          }
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 5_000 });
      const ctx = context(cwd, "finalize-window-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      for (let attempt = 0; attempt < 200 && updateRefCount < 1; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(updateRefCount).toBeGreaterThanOrEqual(1);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "turn";
      const agentEndSettled = pi.emit("agent_end", ctx);
      for (let attempt = 0; attempt < 200 && !finalizeAtGate; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(finalizeAtGate).toBe(true);

      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      let undoSettled = false;
      const undoRun = pi.runCommand("undo", ctx).then(() => {
        undoSettled = true;
      });
      // The undo must be blocked by the in-flight finalize, not run early.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(undoSettled).toBe(false);

      releaseUpdateRef!();
      await undoRun;
      await agentEndSettled;
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
    } finally {
      releaseUpdateRef?.();
      await rmRetry(cwd);
    }
  });

  it("returns from agent_end when the finalize overruns its deadline, still recording the turn", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-finalize-deadline-"));
    const gate = Promise.withResolvers<void>();
    const parked = Promise.withResolvers<void>();
    let updateRefCount = 0;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        // The second update-ref is the after-snapshot: park the finalize there.
        if (args[0] === "update-ref" && ++updateRefCount >= 2) {
          parked.resolve();
          await gate.promise;
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: runner,
        captureDeadlineMs: 5_000,
        finalizeDeadlineMs: 200,
      });
      const ctx = context(cwd, "finalize-deadline-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "turn";
      const agentEnd = pi.emit("agent_end", ctx);
      await parked.promise;
      // Handler returns while the after-snapshot is still parked.
      await agentEnd;

      gate.resolve();
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.runCommand("undo", ctx);
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("base\n");
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });

  it.each(["session_start", "session_switch"] as const)(
    "records a late-finalizing turn in its own session after the session switched (%s)",
    async (switchEvent) => {
      const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-switch-"));
      const gate = Promise.withResolvers<void>();
      const parked = Promise.withResolvers<void>();
      const finalizeStarted = Promise.withResolvers<void>();
      let released = false;
      let updateRefCount = 0;
      const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
        const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
        const gated: GitRunner = async (args, options) => {
          // Only the after-snapshot's `add` (inside finalizeTurn) runs post-release.
          if (released && args.includes("add")) finalizeStarted.resolve();
          if (args[0] === "update-ref" && ++updateRefCount === 1) {
            parked.resolve();
            await gate.promise;
          }
          return inner(args, options);
        };
        gated.cwd = workCwd;
        return gated;
      };
      try {
        const pi = new FakeExtensionApi();
        ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
        // One live manager whose id changes in place, as on /new.
        const ctx = context(cwd, "switch-a");
        let liveId = "switch-a";
        ctx.sessionManager.getSessionId = () => liveId;
        ctx.navigateTree = async (targetId) => {
          ctx.leaf = targetId;
          return { cancelled: false };
        };
        await pi.emit("session_start", ctx);
        await writeFile(join(cwd, "tracked.txt"), "base\n");
        // Park the before-snapshot so the turn's finalize is deferred past the
        // capture deadline and starts only after the session switched.
        await pi.emit("before_agent_start", ctx);
        await parked.promise;
        await writeFile(join(cwd, "tracked.txt"), "changed\n");
        ctx.leaf = "turn";
        await pi.emit("agent_end", ctx);

        if (switchEvent === "session_switch") await pi.emit("session_before_switch", ctx);
        liveId = "switch-b";
        await pi.emit(switchEvent, ctx);
        released = true;
        gate.resolve();
        // Hold the live id on B until finalizeTurn has begun under it.
        await finalizeStarted.promise;

        // Undo waits a bounded time on A's finalize; retry until it has settled.
        liveId = "switch-a";
        let message = "";
        for (let attempt = 0; attempt < 50; attempt += 1) {
          await pi.runCommand("undo", ctx);
          message = ctx.ui.notifications.at(-1)?.message ?? "";
          if (!message.includes("still being finalized")) break;
        }
        expect(message).toMatch(/^Undid/);

        // The turn belongs to A: B must hold no history (nothing to redo).
        liveId = "switch-b";
        await pi.runCommand("redo", ctx);
        expect(ctx.ui.notifications.at(-1)?.message).toBe("Nothing to redo in this session.");
      } finally {
        gate.resolve();
        await rmRetry(cwd);
      }
    },
  );

  it("records a gap when another session's turn runs during a deferred after-snapshot", async () => {
    // The workspace is shared across sessions: session B's edits made while
    // A's after-snapshot is still reading it land in A's checkpoint, and an
    // /undo in A would then revert B's work.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-cross-session-"));
    const gate = Promise.withResolvers<void>();
    const parked = Promise.withResolvers<void>();
    let parkNextAdd = false;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (parkNextAdd && args.includes("add")) {
          parkNextAdd = false;
          parked.resolve();
          await gate.promise;
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, {
        gitRunnerFactory: runner,
        // Long: before_agent_start must return only after each before-snapshot,
        // so the parked `add` is A's after-snapshot and nothing else.
        captureDeadlineMs: 5_000,
        finalizeDeadlineMs: 200,
      });
      const ctx = context(cwd, "fence-a");
      let liveId = "fence-a";
      ctx.sessionManager.getSessionId = () => liveId;
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "A\n");
      ctx.leaf = "a-turn";
      // Park A's after-snapshot before it reads the workspace.
      parkNextAdd = true;
      const agentEnd = pi.emit("agent_end", ctx);
      await parked.promise;
      await agentEnd;

      // /new: session B runs a whole turn while A's finalize is parked.
      liveId = "fence-b";
      ctx.leaf = "b-start";
      await pi.emit("session_start", ctx);
      await pi.emit("before_agent_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "B\n");
      ctx.leaf = "b-turn";
      await pi.emit("agent_end", ctx);
      gate.resolve();

      // /resume A: undo waits a bounded time on A's finalize; retry until it settled.
      await pi.emit("session_before_switch", ctx);
      liveId = "fence-a";
      ctx.leaf = "a-turn";
      await pi.emit("session_switch", ctx);
      let message = "";
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await pi.runCommand("undo", ctx);
        message = ctx.ui.notifications.at(-1)?.message ?? "";
        if (!message.includes("still being finalized")) break;
      }
      expect(message).toBe(
        "Undid the session turn, but files were not restored because the next turn started before this turn's file snapshot finished.",
      );
      await expect(readFile(join(cwd, "tracked.txt"), "utf8")).resolves.toBe("B\n");
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });

  it("reads the finalize guard after the idle wait when undo is issued mid-stream", async () => {
    // The host runs commands during streaming and stops waiting on an
    // agent_end handler after its cap, while the finalize keeps running.
    // A guard snapshotted before the idle wait misses that finalize and undoes
    // against a history that does not contain the turn yet.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-midstream-"));
    const gate = Promise.withResolvers<void>();
    const beforeSnapshot = Promise.withResolvers<void>();
    const finalizeParked = Promise.withResolvers<void>();
    let updateRefCount = 0;
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (args[0] !== "update-ref") return inner(args, options);
        updateRefCount += 1;
        // Park the after-snapshot so the finalize outlives the host's wait.
        if (updateRefCount >= 2) {
          finalizeParked.resolve();
          await gate.promise;
        }
        const result = await inner(args, options);
        if (updateRefCount === 1) beforeSnapshot.resolve();
        return result;
      };
      gated.cwd = workCwd;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
      const ctx = context(cwd, "midstream-session");
      await pi.emit("session_start", ctx);
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await pi.emit("before_agent_start", ctx);
      await beforeSnapshot.promise;
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      ctx.leaf = "turn";
      const idle = Promise.withResolvers<void>();
      ctx.waitForIdle = () => idle.promise;

      // Issued mid-stream: no finalize is registered yet.
      const undoRun = pi.runCommand("undo", ctx);
      const agentEnd = pi.emit("agent_end", ctx);
      // Host cap elapsed: idle resolves while the finalize is still parked.
      await finalizeParked.promise;
      idle.resolve();
      await undoRun;
      expect(ctx.ui.notifications.at(-1)?.message).toContain("still being finalized");
      expect(ctx.leaf).toBe("turn");
      gate.resolve();
      await agentEnd;
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });

  it("refuses undo while the host is idle but the run's agent_end has not arrived", async () => {
    // The host emits agent_end to extensions after its post-run maintenance,
    // so its idle wait can resolve with turn 2 still unclaimed. Undoing then
    // reverted turn 1, and turn 2's late finalize stranded it: redo found
    // nothing and turn 1 could never be undone again.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-late-end-"));
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { captureDeadlineMs: 200 });
      const ctx = context(cwd, "late-end-session");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      const file = join(cwd, "tracked.txt");
      const turn = async (leaf: string, content: string, end: boolean) => {
        await pi.emit("before_agent_start", ctx);
        await pi.emit("agent_start", ctx);
        await pi.emit("tool_call", ctx);
        await writeFile(file, content);
        ctx.leaf = leaf;
        if (end) await pi.emit("agent_end", ctx);
      };
      const undo = async (): Promise<string> => {
        let message = "";
        for (let attempt = 0; attempt < 50; attempt += 1) {
          await pi.runCommand("undo", ctx);
          message = ctx.ui.notifications.at(-1)?.message ?? "";
          if (!message.includes("still being")) break;
          await sleep(50);
        }
        return message;
      };
      await pi.emit("session_start", ctx);
      await writeFile(file, "base\n");
      await turn("turn1", "one\n", true);
      await turn("turn2", "two\n", false);

      // Refused on the late agent_end alone: the idle poll would only add its
      // own deadline on top.
      let idleChecks = 0;
      ctx.isIdle = () => {
        idleChecks += 1;
        return true;
      };
      await pi.runCommand("undo", ctx);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("still being finalized");
      expect(idleChecks).toBe(0);
      expect(ctx.leaf).toBe("turn2");
      await expect(readFile(file, "utf8")).resolves.toBe("two\n");

      await pi.emit("agent_end", ctx);
      expect(await undo()).toContain("file snapshot restored");
      await expect(readFile(file, "utf8")).resolves.toBe("one\n");
      expect(await undo()).toContain("file snapshot restored");
      await expect(readFile(file, "utf8")).resolves.toBe("base\n");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("waits for the host to report idle after its loop ends before undoing", async () => {
    // The command's idle wait ends with the host's agent loop; `isIdle()`
    // stays false through the post-run maintenance after it.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-idle-lag-"));
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { captureDeadlineMs: 10_000 });
      const ctx = context(cwd, "idle-lag-session");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      const file = join(cwd, "tracked.txt");
      await pi.emit("session_start", ctx);
      await writeFile(file, "base\n");
      await pi.emit("before_agent_start", ctx);
      await pi.emit("agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(file, "one\n");
      ctx.leaf = "turn1";
      await pi.emit("agent_end", ctx);

      // Busy for 200 ms from the first check, so slower work ahead of the
      // poll cannot use up the window and hide a missing poll.
      let firstCheck: number | undefined;
      ctx.isIdle = () => {
        firstCheck ??= Date.now();
        return Date.now() - firstCheck >= 200;
      };
      await pi.runCommand("undo", ctx);
      expect(Date.now() - (firstCheck ?? Date.now())).toBeGreaterThanOrEqual(200);
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
      await expect(readFile(file, "utf8")).resolves.toBe("base\n");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("settles a turn a late willContinue agent_end holds before undoing past it", async () => {
    // The run's late agent_end can schedule a continuation, which holds the
    // turn open. Waiting for it must come before the continuation settle, or
    // the settle sees nothing held and undo navigates past the open turn.
    // Pins only that ordering, not what a continuation running afterwards does.
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-late-continue-"));
    try {
      const pi = new FakeExtensionApi();
      // Generous: every wait here ends on a real event, never on the deadline.
      ompUndoRedo(pi as never, { captureDeadlineMs: 10_000 });
      const ctx = context(cwd, "late-continue-session");
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      const file = join(cwd, "tracked.txt");
      const turn = async (leaf: string, content: string) => {
        await pi.emit("before_agent_start", ctx);
        await pi.emit("agent_start", ctx);
        await pi.emit("tool_call", ctx);
        await writeFile(file, content);
        ctx.leaf = leaf;
      };
      await pi.emit("session_start", ctx);
      await writeFile(file, "base\n");
      await turn("turn1", "one\n");
      await pi.emit("agent_end", ctx);
      await turn("turn2", "two\n");

      // The host loop is idle at once; the fake idle wait only signals that
      // undo got past it, so agent_end lands while undo waits for it.
      const idle = Promise.withResolvers<void>();
      ctx.waitForIdle = async () => idle.resolve();
      const undoRun = pi.runCommand("undo", ctx);
      await idle.promise;
      await sleep(20); // parked on the run's agent_end
      await pi.emit("agent_end", ctx, { type: "agent_end", willContinue: true });
      await undoRun;
      expect(ctx.ui.notifications.at(-1)?.message).toContain("file snapshot restored");
      expect(ctx.leaf).toBe("turn1");
      await expect(readFile(file, "utf8")).resolves.toBe("one\n");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("drops only the deferred turn whose after-snapshot raced the next turn", async () => {
    // Regression: a finalize waiting behind the previous turn's finalize left
    // its checkpoint in the pending slot, and the next before_agent_start
    // released it — deleting the before-ref of a checkpoint that was then
    // recorded anyway, leaving an unreferenced (gc-prunable) before-commit.
    // Turn 2's after-snapshot here is taken after turn 3 started, so it also
    // holds turn 3's edits: that turn is recorded session-only and both of
    // its refs go together, while turn 1's checkpoint survives intact.
    const cwd = await makeRepository("omp-undo-redo-defer-");
    const gate = Promise.withResolvers<void>();
    let retainSeen = 0;
    let parked = false;
    let addSeen = 0;
    const addListeners = new Set<() => void>();
    const waitForAdds = (n: number): Promise<void> =>
      new Promise((resolve) => {
        const check = () => {
          if (addSeen >= n) resolve();
        };
        addListeners.add(check);
        check();
      });
    const runner: NonNullable<OmpUndoRedoDependencies["gitRunnerFactory"]> = (workCwd, env) => {
      const inner = env ? createGitRunner(workCwd, { env }) : createGitRunner(workCwd);
      const gated: GitRunner = async (args, options) => {
        if (args.includes("add")) {
          const result = await inner(args, options);
          addSeen += 1;
          addListeners.forEach((l) => l());
          return result;
        }
        // The retain of the FIRST turn: park its finalize so the second
        // turn's finalize has to queue behind it.
        if (args[0] === "update-ref" && args.includes("--stdin")) {
          retainSeen += 1;
          if (retainSeen === 1) {
            parked = true;
            await gate.promise;
          }
        }
        return inner(args, options);
      };
      gated.cwd = workCwd;
      if (env) gated.env = env;
      return gated;
    };
    try {
      const pi = new FakeExtensionApi();
      ompUndoRedo(pi as never, { gitRunnerFactory: runner, captureDeadlineMs: 200 });
      const ctx = context(cwd, "defer-session");
      await pi.emit("session_start", ctx);

      ctx.leaf = "leaf0";
      await pi.emit("before_agent_start", ctx);
      await waitForAdds(1);
      await writeFile(join(cwd, "t1.txt"), "t1\n");
      ctx.leaf = "leaf1";
      const end1 = pi.emit("agent_end", ctx);
      for (let attempt = 0; attempt < 200 && !parked; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(parked).toBe(true);

      // Turn 2 captures normally, but its finalize must queue behind turn 1's.
      await pi.emit("before_agent_start", ctx);
      await waitForAdds(3);
      await writeFile(join(cwd, "t2.txt"), "t2\n");
      ctx.leaf = "leaf2";
      await pi.emit("agent_end", ctx);
      // Turn 3 starts before turn 2's finalize got to record anything.
      await pi.emit("before_agent_start", ctx);

      gate.resolve();
      await end1;
      ctx.navigateTree = async (targetId) => {
        ctx.leaf = targetId;
        return { cancelled: false };
      };
      // Undo retries until no finalize is outstanding, which is the only
      // observable "everything settled" signal.
      const messages: string[] = [];
      for (let undos = 0; undos < 2; undos += 1) {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          await pi.runCommand("undo", ctx);
          const message = ctx.ui.notifications.at(-1)?.message ?? "";
          if (
            message.includes("Nothing to undo") ||
            message.includes("still being captured") ||
            message.includes("still being finalized")
          ) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            continue;
          }
          messages.push(message);
          break;
        }
      }
      expect(messages[0]).toContain("files were not restored");
      // Turn 1 kept its file checkpoint: only the turn whose snapshot raced
      // the next turn is dropped.
      expect(messages[1]).toContain("file snapshot restored");
      // Exactly turn 1's retained pair: turn 2's released checkpoint leaves
      // neither a half-released ref nor an unreachable snapshot commit.
      const refs = await privateRefs(cwd);
      expect(refs.filter((ref) => ref.includes("/history/"))).toHaveLength(2);
    } finally {
      gate.resolve();
      await rmRetry(cwd);
    }
  });
});
