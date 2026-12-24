import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { historyDirectory } from "../../src/history/layout.js";
import { activeHeartbeatPath } from "../../src/history/liveness.js";
import ompUndoRedo, { type OmpUndoRedoDependencies } from "../../src/index.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { canonicalCwd, checkpointNamespace } from "../../src/infra/paths.js";
import type { GitRunner } from "../../src/types.js";
import {
  context,
  FakeExtensionApi,
  git,
  gitRepository,
  makeRepository,
  rmRetry,
  type TestEntry,
} from "../helpers/index.js";

// OMP's `/move`, `/wt` and `!cd` change `ctx.cwd` and keep the session, with no event.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** Canonical, as `holdingGit` sees a worktree: Windows' TEMP can be an 8.3 short path. */
async function repository(): Promise<string> {
  const cwd = canonicalCwd(await makeRepository("omp-undo-redo-move-"));
  cleanup.push(() => rmRetry(cwd, 10));
  return cwd;
}

async function plainFolder(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-move-plain-"));
  cleanup.push(() => rmRetry(cwd, 10));
  await writeFile(join(cwd, "tracked.txt"), "base\n");
  return cwd;
}

async function linkedWorktree(main: string): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-move-linked-"));
  cleanup.push(() => rmRetry(cwd, 10));
  await git(main, ["worktree", "add", "-q", "-b", "linked", cwd]);
  return cwd;
}

const read = (cwd: string, file = "tracked.txt") => readFile(join(cwd, file), "utf8");

/** The liveness marker of session `id` in the store of the repository at `cwd`. */
async function marker(cwd: string, id: string): Promise<string> {
  const directory = historyDirectory(await gitRepository(cwd));
  return readFile(activeHeartbeatPath(directory, checkpointNamespace(id)), "utf8");
}

/** Git runners whose commands first wait for what `hold` returns. */
function holdingGit(
  hold: (cwd: string, args: string[]) => Promise<void> | undefined,
): OmpUndoRedoDependencies["gitRunnerFactory"] {
  return (cwd, env) => {
    const inner = createGitRunner(cwd, { env });
    const held: GitRunner = async (args, options) => {
      await hold(cwd, args);
      return inner(args, options);
    };
    held.cwd = cwd;
    return held;
  };
}

/** A session at `cwd` whose tree follows `parentId`, as the host's does. */
async function startSession(
  cwd: string,
  id: string,
  deps: OmpUndoRedoDependencies = {},
  announced = true,
) {
  const pi = new FakeExtensionApi();
  ompUndoRedo(pi as never, deps);
  const ctx = context(cwd, id);
  const entries = new Map<string, TestEntry>();
  const branch = (from: string | null = ctx.leaf): TestEntry[] => {
    const entry = from === null ? undefined : entries.get(from);
    return entry ? [...branch(entry.parentId), entry] : [];
  };
  ctx.sessionManager.getBranch = branch as () => TestEntry[];
  ctx.sessionManager.getEntry = (entryId) => entries.get(entryId);
  ctx.navigateTree = async (target) => {
    ctx.leaf = target;
    return { cancelled: false };
  };
  const say = (entryId: string, role: string) => {
    const parentId = entries.has(ctx.leaf) ? ctx.leaf : null;
    entries.set(entryId, { id: entryId, parentId, type: "message", message: { role } });
    ctx.leaf = entryId;
  };
  if (announced) await pi.emit("session_start", ctx);
  cleanup.push(() => pi.emit("session_shutdown", ctx));
  return {
    pi,
    ctx,
    /** One prompt whose run writes `text` to tracked.txt of the current folder. */
    async turn(name: string, text: string, beforeEnd?: () => unknown) {
      say(`${name}-prompt`, "user");
      await pi.emit("before_agent_start", ctx);
      await pi.emit("tool_call", ctx);
      await writeFile(join(ctx.cwd, "tracked.txt"), text);
      say(`${name}-reply`, "assistant");
      await beforeEnd?.();
      await pi.emit("agent_end", ctx);
    },
    async run(command: "undo" | "redo"): Promise<string> {
      for (;;) {
        await pi.runCommand(command, ctx);
        const message = ctx.ui.notifications.at(-1)?.message ?? "";
        if (!message.includes("still being")) return message;
      }
    },
  };
}

const RESTORED = /file snapshot restored/;
const CONVERSATION_ONLY = /^Undid the session turn, but files were not restored because /;

describe("a session moved to another folder", () => {
  it.each([
    ["another repository", repository, repository],
    ["a linked worktree of the same repository", repository, linkedWorktree],
    ["a non-Git folder", repository, plainFolder],
    ["a non-Git folder, from another one", plainFolder, plainFolder],
  ])("undoes only in the new folder after a move to %s", async (name, from, to) => {
    const left = await from();
    const entered = await to(left);
    const { ctx, turn, run } = await startSession(left, `move ${name}`);
    await turn("one", "one\n");
    await writeFile(join(left, "colleague.txt"), "theirs\n");

    ctx.cwd = entered;
    await turn("two", "two\n");
    expect(await run("undo")).toMatch(RESTORED);
    expect([ctx.leaf, await read(entered), await read(left)]).toEqual([
      "two-prompt",
      "base\n",
      "one\n",
    ]);
    expect(await run("redo")).toMatch(RESTORED);
    expect([ctx.leaf, await read(entered), await read(left)]).toEqual([
      "two-reply",
      "two\n",
      "one\n",
    ]);
    await run("undo");
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(entered), await read(left)]).toEqual([
      "one-prompt",
      "base\n",
      "one\n",
    ]);
    expect(await read(left, "colleague.txt")).toBe("theirs\n");
    expect(await run("undo")).toBe("Nothing to undo in this session.");
  });

  it("leaves the old folder alone when undo or redo is the first thing after the move", async () => {
    const [left, entered] = [await repository(), await repository()];
    const { ctx, turn, run } = await startSession(left, "move-then-command");
    await turn("one", "one\n");
    await turn("two", "two\n");
    await run("undo");
    expect(await read(left)).toBe("one\n");

    ctx.cwd = entered;
    expect(await run("redo")).toBe("Nothing to redo in this session.");
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left), await read(entered)]).toEqual([
      "one-prompt",
      "one\n",
      "base\n",
    ]);
  });

  it("leaves the old folder alone after a move to a folder snapshots are refused in", async () => {
    const left = await repository();
    const { ctx, turn, run } = await startSession(left, "move-to-temp");
    await turn("one", "one\n");
    ctx.cwd = tmpdir();
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left)]).toEqual(["one-prompt", "one\n"]);
    expect(ctx.ui.notifications.some((n) => n.message.includes("temp directory"))).toBe(true);
    expect(await marker(left, "move-to-temp")).toBe("");
  });

  it("restores the first folder's files again once the session moved back", async () => {
    const [first, second] = [await repository(), await repository()];
    const { ctx, turn, run } = await startSession(first, "move-back");
    await turn("one", "one\n");
    ctx.cwd = second;
    await turn("two", "two\n");
    ctx.cwd = first;
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(first), await read(second)]).toEqual([
      "two-prompt",
      "one\n",
      "two\n",
    ]);
    expect(await run("undo")).toMatch(RESTORED);
    expect([ctx.leaf, await read(first), await read(second)]).toEqual([
      "one-prompt",
      "base\n",
      "two\n",
    ]);
  });

  it("keeps undo conversation-only after moving back from a linked worktree", async () => {
    const main = await repository();
    const linked = await linkedWorktree(main);
    const { ctx, turn, run } = await startSession(main, "move-back-linked");
    await turn("one", "one\n");
    ctx.cwd = linked;
    await turn("two", "two\n");
    ctx.cwd = main;
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(main), await read(linked)]).toEqual([
      "one-prompt",
      "one\n",
      "two\n",
    ]);
    const warnings = ctx.ui.notifications.filter((n) => n.level === "warning");
    expect(warnings.map((n) => n.message)).toEqual([
      expect.stringContaining("moved to another folder"),
      expect.stringContaining("moved to another folder"),
    ]);
  });

  it("does not bring back a redo a prompt in the other folder cleared", async () => {
    const [first, second] = [await repository(), await repository()];
    const { ctx, turn, run } = await startSession(first, "move-redo");
    await turn("one", "one\n");
    await turn("two", "two\n");
    await run("undo");
    ctx.cwd = second;
    await turn("three", "three\n");
    ctx.cwd = first;
    expect(await run("redo")).toBe("Nothing to redo in this session.");
    expect([ctx.leaf, await read(first)]).toEqual(["three-reply", "one\n"]);
  });

  it("keeps file undo and redo when it moves within one worktree", async () => {
    const root = await repository();
    const sub = join(root, "sub");
    await mkdir(sub);
    const { ctx, turn, run } = await startSession(root, "move-within");
    await turn("one", "one\n");
    await run("undo");
    expect(await read(root)).toBe("base\n");
    ctx.cwd = sub;
    expect(await run("redo")).toMatch(RESTORED);
    expect(await read(root)).toBe("one\n");
    await turn("two", "in sub\n");
    expect(await run("undo")).toMatch(RESTORED);
    await expect(read(sub)).rejects.toThrow();
    expect(await run("undo")).toMatch(RESTORED);
    expect([ctx.leaf, await read(root)]).toEqual(["one-prompt", "base\n"]);
  });

  it("records each turn once when the old folder's last one outlives the move", async () => {
    const [left, entered] = [await repository(), await repository()];
    const gate = Promise.withResolvers<void>();
    cleanup.push(async () => gate.resolve());
    let ending = false;
    const { ctx, turn, run } = await startSession(left, "move-mid-finalize", {
      gitRunnerFactory: holdingGit((cwd, args) =>
        ending && cwd === left && args.includes("add") ? gate.promise : undefined,
      ),
      captureDeadlineMs: 300,
      finalizeDeadlineMs: 300,
    });
    await turn("one", "one\n", () => (ending = true));
    ctx.cwd = entered;
    await turn("two", "two\n");
    gate.resolve();
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left), await read(entered)]).toEqual([
      "two-prompt",
      "one\n",
      "two\n",
    ]);
    await turn("three", "three\n");
    expect(await run("undo")).toMatch(RESTORED);
    expect(await read(entered)).toBe("two\n");
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left)]).toEqual(["one-prompt", "one\n"]);
    expect(await run("undo")).toBe("Nothing to undo in this session.");
  });

  it("snapshots the first turn after a move once the old folder's last one finished", async () => {
    const [left, entered] = [await repository(), await repository()];
    const gate = Promise.withResolvers<void>();
    cleanup.push(async () => gate.resolve());
    let ending = false;
    // Started in `entered`, so its store exists and looking it up again is one
    // git command: turn one's after-snapshot, let go only then, takes longer.
    const { ctx, turn, run } = await startSession(entered, "move-finalize-in-time", {
      gitRunnerFactory: holdingGit((cwd, args) => {
        if (!ending) return undefined;
        if (cwd === entered && args[0] === "rev-parse") gate.resolve();
        return cwd === left && args.includes("add") ? gate.promise : undefined;
      }),
      captureDeadlineMs: 20_000,
      finalizeDeadlineMs: 300,
    });
    ctx.cwd = left;
    await turn("one", "one\n", () => (ending = true));
    ctx.cwd = entered;
    await turn("two", "two\n");
    expect(await run("undo")).toMatch(RESTORED);
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left), await read(entered)]).toEqual([
      "one-prompt",
      "one\n",
      "base\n",
    ]);
    expect(await run("undo")).toBe("Nothing to undo in this session.");
  });

  it("refuses undo when the old folder's turn ends while it looks up the new one", async () => {
    const [left, entered] = [await repository(), await repository()];
    const lookingUp = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<void>();
    cleanup.push(async () => (lookup.resolve(), snapshot.resolve()));
    let ending = false;
    const { pi, ctx, turn, run } = await startSession(left, "move-undo-race", {
      gitRunnerFactory: holdingGit((cwd, args) => {
        if (cwd === entered && args[0] === "rev-parse") {
          lookingUp.resolve();
          return lookup.promise;
        }
        return ending && args.includes("add") ? snapshot.promise : undefined;
      }),
      captureDeadlineMs: 300,
      finalizeDeadlineMs: 300,
    });
    await turn("one", "one\n");
    let undo: Promise<void> | undefined;
    // Leaves the file as turn one did, so undoing turn one here would succeed.
    await turn("two", "one\n", async () => {
      ctx.cwd = entered;
      undo = pi.runCommand("undo", ctx);
      await lookingUp.promise;
      ending = true;
    });
    lookup.resolve();
    await undo;
    expect(ctx.ui.notifications.at(-1)?.message).toContain("still being finalized");
    expect([ctx.leaf, await read(left)]).toEqual(["two-reply", "one\n"]);
    snapshot.resolve();
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left)]).toEqual(["two-prompt", "one\n"]);
  });

  it("leaves the old folder alone when a turn it moved during is the first recorded", async () => {
    const [left, entered] = [await repository(), await repository()];
    // No session_start: the turn's own finalize builds the navigation.
    const { ctx, turn, run } = await startSession(left, "move-unannounced", {}, false);
    await turn("one", "one\n", () => (ctx.cwd = entered));
    expect(await run("undo")).toMatch(CONVERSATION_ONLY);
    expect([ctx.leaf, await read(left), await read(entered)]).toEqual([
      "one-prompt",
      "one\n",
      "base\n",
    ]);
  });

  it("drops its claim on the old folder's history, which can then expire", async () => {
    const [left, entered] = [await repository(), await repository()];
    const id = "move-heartbeat";
    const { ctx, turn } = await startSession(left, id);
    await turn("one", "one\n");
    expect(await marker(left, id)).toContain(String(process.pid));
    ctx.cwd = entered;
    await turn("two", "two\n");
    expect(await marker(entered, id)).toContain(String(process.pid));
    expect(await marker(left, id)).toBe("");
  });
});
