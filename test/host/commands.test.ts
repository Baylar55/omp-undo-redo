import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { context } from "../helpers/index.js";
import { runNavigation } from "../../src/host/commands.js";
import { SessionNavigation } from "../../src/session/navigation.js";
import { describe, expect, it, vi } from "vitest";
import type {
  GitCheckpoint,
  GitRepository,
  GitRunner,
  NavigationPort,
  RestoreIntent,
  SessionOnlyCheckpoint,
} from "../../src/types.js";
import { reconstructSessionHistory } from "../../src/history/reconstruct.js";
import { recoverInterruptedRestore } from "../../src/session/recovery.js";
import { TROUBLESHOOTING_URL } from "../../src/shared-texts.js";

function mockGit(): GitRunner {
  return async () => ({ stdout: "", stderr: "", code: 0 });
}

function port(): NavigationPort & { leaf: string; navigateCalls: string[] } {
  const raw: Record<
    string,
    { id: string; parentId: string | null; type: string; message?: { role?: string } }
  > = {};
  function add(id: string, parentId: string | null, role?: string) {
    raw[id] = { id, parentId, type: "message", ...(role ? { message: { role } } : {}) };
  }
  add("u1", null, "user");
  add("a1", "u1", "assistant");
  add("u2", "a1", "user");
  add("a2", "u2", "assistant");

  const value = {
    leaf: "a2",
    navigateCalls: [] as string[],
    getLeafId() {
      return value.leaf;
    },
    getEntry(id: string) {
      return raw[id];
    },
    getBranch(fromId?: string) {
      const result: Array<{
        id: string;
        parentId: string | null;
        type: string;
        message?: { role?: string };
      }> = [];
      let current = fromId ? raw[fromId] : undefined;
      while (current) {
        result.unshift(current);
        current = current.parentId ? raw[current.parentId] : undefined;
      }
      return result;
    },
    async navigateTree(targetId: string) {
      value.navigateCalls.push(targetId);
      value.leaf = targetId;
      return { cancelled: false };
    },
  };
  return value;
}

function checkpoint(parentLeafId: string | null, leafId: string): GitCheckpoint {
  const repository: GitRepository = {
    worktree: ".",
    gitDir: ".git",
    commonDir: ".git",
    // Missing on purpose: ref releases mark gc-pending in the store, never this repo's .git.
    storeDir: "missing-store",
  };
  return {
    kind: "git",
    repository,
    beforeHash: `before-${leafId}`,
    beforeRef: `refs/omp-undo-redo/history/test/${leafId}/before`,
    afterHash: `after-${leafId}`,
    afterRef: `refs/omp-undo-redo/history/test/${leafId}/after`,
    parentLeafId,
    leafId,
  };
}

function sessionCheckpoint(parentLeafId: string | null, leafId: string): SessionOnlyCheckpoint {
  return {
    kind: "session",
    reason: "not_repository",
    parentLeafId,
    leafId,
  };
}

function makeNavigation(
  session: NavigationPort & { leaf: string; navigateCalls: string[] },
): SessionNavigation {
  return new SessionNavigation(session, mockGit());
}

describe("session navigation", () => {
  it("supports repeated undo and redo", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));

    expect((await navigation.undo()).status).toBe("moved");
    expect(session.leaf).toBe("u2");
    expect((await navigation.undo()).status).toBe("moved");
    expect(session.leaf).toBe("u1");
    expect((await navigation.undo()).status).toBe("empty");

    expect((await navigation.redo()).status).toBe("moved");
    expect(session.leaf).toBe("a1");
    expect((await navigation.redo()).status).toBe("moved");
    expect(session.leaf).toBe("a2");
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("undoes a turn that started on an empty session back to the empty session", async () => {
    for (const make of [checkpoint, sessionCheckpoint]) {
      const session = port();
      session.leaf = "a1";
      const navigation = makeNavigation(session);
      // OMP/Pi rule: a user-message target leaves the leaf on its parent.
      navigation.setNavigateTree(async (targetId) => {
        const oldLeafId = session.leaf;
        session.navigateCalls.push(targetId);
        const target = session.getEntry(targetId)!;
        session.leaf = (target.message?.role === "user" ? target.parentId : targetId) as string;
        await navigation.handleSessionTreeNavigation(oldLeafId, session.leaf);
        return { cancelled: false };
      });
      await navigation.recordTurnEnd(make(null, "a1"));

      expect((await navigation.undo()).status).toBe("moved");
      expect(session.navigateCalls).toEqual(["u1"]);
      expect(session.leaf).toBeNull();
      expect((await navigation.redo()).status).toBe("moved");
      expect(session.leaf).toBe("a1");
    }
  });

  it("serializes overlapping undo and redo operations", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(sessionCheckpoint("u1", "a1"));
    await navigation.recordTurnEnd(sessionCheckpoint("u2", "a2"));

    const undoResults = await Promise.all([navigation.undo(), navigation.undo()]);
    expect(undoResults.map((result) => result.status)).toEqual(["moved", "moved"]);
    expect(session.navigateCalls).toEqual(["u2", "u1"]);
    expect(session.leaf).toBe("u1");
    expect((await navigation.undo()).status).toBe("empty");

    const redoResults = await Promise.all([navigation.redo(), navigation.redo()]);
    expect(redoResults.map((result) => result.status)).toEqual(["moved", "moved"]);
    expect(session.navigateCalls).toEqual(["u2", "u1", "a1", "a2"]);
    expect(session.leaf).toBe("a2");
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("preserves redo for matching internal tree navigation", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    navigation.setNavigateTree(async (targetId) => {
      const oldLeafId = session.leaf;
      session.navigateCalls.push(targetId);
      session.leaf = targetId;
      await navigation.handleSessionTreeNavigation(oldLeafId, targetId);
      return { cancelled: false };
    });
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));

    expect((await navigation.undo()).status).toBe("moved");
    expect((await navigation.redo()).status).toBe("moved");
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("preserves redo when the host lands on the parent of a user-message target", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    // OMP/Pi rule: a user-message target leaves the leaf on its parent.
    navigation.setNavigateTree(async (targetId) => {
      const oldLeafId = session.leaf;
      const target = session.getEntry(targetId)!;
      session.leaf = (target.message?.role === "user" ? target.parentId : targetId) as string;
      await navigation.handleSessionTreeNavigation(oldLeafId, session.leaf);
      return { cancelled: false };
    });
    // Resumed without usable history: checkpoints target the user entries.
    navigation.restoreState(reconstructSessionHistory(session));

    expect((await navigation.undo()).status).toBe("moved");
    expect(session.leaf).toBe("a1");
    expect((await navigation.undo()).status).toBe("moved");
    expect(session.leaf).toBeNull();
    expect((await navigation.redo()).status).toBe("moved");
    expect(session.leaf).toBe("a1");
    expect((await navigation.redo()).status).toBe("moved");
    expect(session.leaf).toBe("a2");
    expect((await navigation.redo()).status).toBe("empty");
  });

  // Stands in for OMP's 30 s per-handler cap: a session_tree handler stuck on
  // its own navigation chain is still pending at the next event-loop turn.
  function settlesPromptly(handler: Promise<void>): Promise<boolean> {
    const { promise: nextTurn, resolve } = Promise.withResolvers<boolean>();
    setImmediate(resolve, false);
    return Promise.race([handler.then(() => true), nextTurn]);
  }

  it("preserves redo when the host appends pending output before its own navigation", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    const settled: boolean[] = [];
    navigation.setNavigateTree(async (targetId) => {
      // OMP flushes `!cmd` output queued while streaming before reading oldLeafId.
      session.leaf = `bash-after-${session.leaf}`;
      const oldLeafId = session.leaf;
      session.leaf = targetId;
      settled.push(
        await settlesPromptly(navigation.handleSessionTreeNavigation(oldLeafId, targetId)),
      );
      return { cancelled: false };
    });
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));

    expect((await navigation.undo()).status).toBe("moved");
    expect((await navigation.redo()).status).toBe("moved");
    expect(session.leaf).toBe("a2");
    expect(settled).toEqual([true, true]);
  });

  it("does not wait on its own navigation when the host lands elsewhere", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    const settled: boolean[] = [];
    navigation.setNavigateTree(async () => {
      const oldLeafId = session.leaf;
      session.leaf = "other";
      settled.push(
        await settlesPromptly(navigation.handleSessionTreeNavigation(oldLeafId, "other")),
      );
      return { cancelled: false };
    });
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));

    expect((await navigation.undo()).status).toBe("moved");
    expect(settled).toEqual([true]);
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("invalidates only redo after unrelated tree navigation", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));
    expect((await navigation.undo()).status).toBe("moved");

    await navigation.handleSessionTreeNavigation("u2", "other");

    expect((await navigation.redo()).status).toBe("empty");
    expect(session.navigateCalls).toEqual(["u2"]);
    expect((await navigation.undo()).status).toBe("moved");
    expect(session.navigateCalls).toEqual(["u2", "u1"]);
  });

  it("treats same-leaf tree events as no-ops", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));
    expect((await navigation.undo()).status).toBe("moved");

    await navigation.handleSessionTreeNavigation("u2", "u2");

    expect((await navigation.redo()).status).toBe("moved");
  });

  it("clears an expected transition after cancelled navigation", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));
    expect((await navigation.undo()).status).toBe("moved");
    navigation.setNavigateTree(async () => ({ cancelled: true }));

    expect((await navigation.redo()).status).toBe("cancelled");
    await navigation.handleSessionTreeNavigation("u2", "a2");

    expect((await navigation.redo()).status).toBe("empty");
  });

  it("clears forward checkpoints on a new branch", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));
    await navigation.undo();
    await navigation.recordTurnEnd(checkpoint("u1", "new-branch"));
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("rejects cancelled navigation", async () => {
    const session = port();
    session.navigateTree = async () => ({ cancelled: true });
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    expect((await navigation.undo()).status).toBe("cancelled");
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("reports Git restore failures and keeps a checkpoint whose refs cannot be listed", async () => {
    const session = port();
    const failingGit: GitRunner = async () => ({ stdout: "", stderr: "fatal", code: 128 });
    const navigation = new SessionNavigation(session, failingGit);
    const unpromoted: GitCheckpoint = {
      ...checkpoint("u1", "a1"),
      beforeRef: "refs/omp-undo-redo/v2/owner/a1/before",
      afterRef: "refs/omp-undo-redo/v2/owner/a1/after",
    };
    await navigation.recordTurnEnd(unpromoted);
    expect((await navigation.undo()).status).toBe("git_failed");
    expect(navigation.snapshot().checkpoints).toEqual([unpromoted]);
  });
  it("serializes turn finalization against an in-flight undo", async () => {
    const session = port();
    let releaseApply: (() => void) | undefined;
    const applyGate = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    let applyCalls = 0;
    const navigation = new SessionNavigation(session, mockGit(), undefined, undefined, async () => {
      applyCalls++;
      await applyGate;
      return { status: "applied", nestedRepositories: [], unreadableFiles: [], restoredFiles: [] };
    });
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(checkpoint("u2", "a2"));

    const pendingUndo = navigation.undo();
    await vi.waitFor(() => expect(applyCalls).toBe(1));

    // Turn finalization lands while the undo is still applying its patch:
    // the cursor must not move until the undo completes and decrements it.
    const pendingFinalize = navigation.recordTurnEnd(checkpoint("a2", "a3"));
    expect(navigation.snapshot()).toEqual({
      checkpoints: [checkpoint("u1", "a1"), checkpoint("u2", "a2")],
      currentIndex: 1,
    });

    releaseApply!();
    await Promise.all([pendingUndo, pendingFinalize]);

    // FIFO order: the undo finishes first (cursor 0), then the new turn
    // discards the undone checkpoint and appends itself.
    const finalState = navigation.snapshot();
    expect(finalState.checkpoints.map((entry) => entry.leafId)).toEqual(["a1", "a3"]);
    expect(finalState.currentIndex).toBe(1);
    expect((await navigation.redo()).status).toBe("empty");
  });

  it("supports repeated session-only undo and redo", async () => {
    const session = port();
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(sessionCheckpoint("u1", "a1"));
    await navigation.recordTurnEnd(sessionCheckpoint("u2", "a2"));

    expect(await navigation.undo()).toEqual({
      status: "moved",
      files: "unavailable",
      reason: "not_repository",
    });
    expect(await navigation.undo()).toEqual({
      status: "moved",
      files: "unavailable",
      reason: "not_repository",
    });
    expect(await navigation.redo()).toEqual({
      status: "moved",
      files: "unavailable",
      reason: "not_repository",
    });
    expect(await navigation.redo()).toEqual({
      status: "moved",
      files: "unavailable",
      reason: "not_repository",
    });
  });

  it("keeps file checkpoints on both sides of a session-only turn", async () => {
    const session = port();
    const applied: Array<[string, string]> = [];
    const navigation = new SessionNavigation(
      session,
      mockGit(),
      undefined,
      undefined,
      async (_checkpoint, sourceHash, targetHash) => {
        applied.push([sourceHash, targetHash]);
        return {
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: ["a.txt"],
        };
      },
    );
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    await navigation.recordTurnEnd(sessionCheckpoint("a1", "a2"));
    await navigation.recordTurnEnd(checkpoint("a2", "a3"));

    // A turn with no file snapshot moves the session only; it must not
    // destroy the file history recorded before or after it.
    expect(await navigation.undo()).toEqual({
      status: "moved",
      files: "restored",
      restoredFiles: ["a.txt"],
    });
    expect(await navigation.undo()).toMatchObject({
      files: "unavailable",
      reason: "not_repository",
    });
    expect(await navigation.undo()).toEqual({
      status: "moved",
      files: "restored",
      restoredFiles: ["a.txt"],
    });
    expect(session.leaf).toBe("u1");
    expect(applied).toEqual([
      ["after-a3", "before-a3"],
      ["after-a1", "before-a1"],
    ]);

    expect(await navigation.redo()).toEqual({
      status: "moved",
      files: "restored",
      restoredFiles: ["a.txt"],
    });
    expect(applied.at(-1)).toEqual(["before-a1", "after-a1"]);
  });

  it("does not move the history index when session navigation is cancelled", async () => {
    const session = port();
    session.navigateTree = async () => ({ cancelled: true });
    const navigation = makeNavigation(session);
    await navigation.recordTurnEnd(sessionCheckpoint("u1", "a1"));

    expect((await navigation.undo()).status).toBe("cancelled");
    navigation.setNavigateTree(async () => ({ cancelled: false }));
    expect((await navigation.undo()).status).toBe("moved");
  });

  it("does not call Git while suspending session-only entries", async () => {
    let calls = 0;
    const git: GitRunner = async () => {
      calls++;
      return { stdout: "", stderr: "", code: 0 };
    };
    const navigation = new SessionNavigation(port(), git);
    await navigation.recordTurnEnd(sessionCheckpoint("u1", "a1"));
    await navigation.suspend();
    expect(calls).toBe(0);
  });

  it("keeps the restore intent when the moved cursor could not be saved", async () => {
    const intents: string[] = [];
    const make = (save: () => Promise<void>) =>
      new SessionNavigation(
        port(),
        mockGit(),
        undefined,
        save,
        async () => ({
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: [],
        }),
        {
          save: async (intent) => void intents.push(`save ${intent.direction}`),
          clear: async () => void intents.push("clear"),
        },
      );
    const saved = make(async () => undefined);
    await saved.recordTurnEnd(checkpoint("u1", "a1"));
    expect((await saved.undo()).status).toBe("moved");
    expect(intents.splice(0)).toEqual(["save undo", "clear"]);

    let failing = false;
    const unsaved = make(async () => {
      if (failing) throw new Error("disk full");
    });
    await unsaved.recordTurnEnd(checkpoint("u1", "a1"));
    failing = true;
    expect((await unsaved.undo()).status).toBe("moved");
    expect(intents).toEqual(["save undo"]);
  });

  it("never saves state after suspend, even from work already queued", async () => {
    const applyGate = Promise.withResolvers<void>();
    let applyCalls = 0;
    const saves: number[] = [];
    const intents: string[] = [];
    const refUpdates: string[] = [];
    const navigation = new SessionNavigation(
      port(),
      async (_args, options) => {
        if (options?.stdin) refUpdates.push(options.stdin);
        return { stdout: "", stderr: "", code: 0 };
      },
      undefined,
      async (state) => void saves.push(state.checkpoints.length),
      async () => {
        applyCalls++;
        await applyGate.promise;
        return {
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: [],
        };
      },
      {
        save: async (intent) => void intents.push(`save ${intent.direction}`),
        clear: async () => void intents.push("clear"),
      },
    );
    await navigation.recordTurnEnd(checkpoint("u1", "a1"));
    saves.length = 0;

    const pendingUndo = navigation.undo();
    await vi.waitFor(() => expect(applyCalls).toBe(1));
    await navigation.suspend();
    applyGate.resolve();
    await pendingUndo;
    await navigation.recordTurnEnd(checkpoint("a1", "a2"));

    // An empty save deletes the history file; a one-entry save truncates it.
    expect(saves).toEqual([]);
    // The intent survives so the next load can settle the cursor.
    expect(intents).toEqual(["save undo"]);
    // The unsaved turn's refs are released, not orphaned.
    expect(refUpdates.join("")).toContain("delete refs/omp-undo-redo/history/test/a2/before");
  });
});

describe("recoverInterruptedRestore", () => {
  const first = checkpoint("u1", "a1");
  const second = checkpoint("u2", "a2");
  const state = { checkpoints: [first, second], currentIndex: 0 };
  const intentFor = (direction: "undo" | "redo", target: GitCheckpoint): RestoreIntent => ({
    direction,
    beforeRef: target.beforeRef,
    beforeHash: target.beforeHash,
    afterRef: target.afterRef,
    afterHash: target.afterHash,
  });

  it("moves a redo's cursor forward when only the reverse patch applies", async () => {
    const probes: Array<[string, string]> = [];
    const recovery = await recoverInterruptedRestore(
      state,
      intentFor("redo", second),
      async (_c, from, to) => {
        probes.push([from, to]);
        return from === "after-a2";
      },
    );
    expect(probes).toEqual([
      ["before-a2", "after-a2"],
      ["after-a2", "before-a2"],
    ]);
    expect(recovery).toEqual({ outcome: "completed", state: { ...state, currentIndex: 1 } });
  });

  it("calls an intent naming a checkpoint off the cursor stale, and a git failure unknown", async () => {
    const never = async () => {
      throw new Error("must not probe");
    };
    // The undo of `first` landed (cursor saved at -1) before the intent was cleared.
    expect(
      await recoverInterruptedRestore(
        { ...state, currentIndex: -1 },
        intentFor("undo", first),
        never,
      ),
    ).toEqual({ outcome: "stale" });
    expect(await recoverInterruptedRestore(state, intentFor("redo", first), never)).toEqual({
      outcome: "stale",
    });
    expect(
      await recoverInterruptedRestore(state, intentFor("undo", first), async () => null),
    ).toEqual({
      outcome: "unknown",
    });
  });
});

describe("runNavigation", () => {
  it("notifies an unexpected outcome when an unknown status is returned", async () => {
    const ctx = context("cwd", "s1");
    const navigation = {
      undo: async () => ({ status: "unexpected_status" }),
    } as unknown as SessionNavigation;

    const outcome = await runNavigation(
      navigation,
      ctx as unknown as ExtensionCommandContext,
      "undo",
    );
    expect(outcome).toEqual({ status: "unexpected_status" });
    expect(ctx.ui.notifications).toEqual([
      {
        message:
          "Undo finished with an unexpected result; inspect the session and worktree manually.",
        level: "error",
      },
    ]);
  });

  it.each([
    [
      "undo",
      "Undo",
      "undone",
      { storeDir: "missing-store", sourceHash: "after-a1", targetHash: "before-a1" },
    ],
    [
      "redo",
      "Redo",
      "redone",
      { storeDir: "missing-store", sourceHash: "before-a1", targetHash: "after-a1" },
    ],
  ] as const)(
    "names the store and both snapshots when a %s may leave files between them",
    async (direction, verb, done, restore) => {
      const steps = `Restore them by hand from the snapshots in ${restore.storeDir}: ${restore.sourceHash} (before the /${direction}) and ${restore.targetHash} (its result). Steps: ${TROUBLESHOOTING_URL}#restoring-files-after-an-interrupted-undo-or-redo`;
      const debugHint = `To log the cause, restart the agent with OMP_UNDO_REDO_DEBUG=1 and retry: ${TROUBLESHOOTING_URL}#collecting-a-debug-trace`;
      type Stub = (
        sourceHash: string,
      ) => { status: "applied" } | { status: "failed"; interrupted?: true; savedEdits?: string };
      const run = async (cancelled: boolean, apply: Stub) => {
        const session = port();
        const intents: string[] = [];
        let stub: Stub = () => ({ status: "applied" });
        const navigation = new SessionNavigation(
          session,
          mockGit(),
          undefined,
          undefined,
          async (_checkpoint, sourceHash) => {
            const result = stub(sourceHash);
            return result.status === "applied"
              ? {
                  status: "applied",
                  nestedRepositories: [],
                  unreadableFiles: [],
                  restoredFiles: [],
                }
              : result;
          },
          {
            save: async (intent) => void intents.push(`save ${intent.direction}`),
            clear: async () => void intents.push("clear"),
          },
        );
        await navigation.recordTurnEnd(checkpoint("u1", "a1"));
        if (direction === "redo") expect((await navigation.undo()).status).toBe("moved");
        const cursor = navigation.snapshot().currentIndex;
        intents.splice(0);
        stub = apply;
        navigation.setNavigateTree(async () => ({ cancelled }));
        const ctx = context("cwd", "s1");
        const outcome = await runNavigation(
          navigation,
          ctx as unknown as ExtensionCommandContext,
          direction,
        );
        // The cursor stays where the steps say undo history points.
        expect(navigation.snapshot().currentIndex).toBe(cursor);
        expect(intents).toEqual([`save ${direction}`, "clear"]);
        return { outcome, notifications: ctx.ui.notifications };
      };

      const midApply = await run(false, () => ({ status: "failed", interrupted: true }));
      expect(midApply.outcome).toEqual({
        status: "git_failed",
        failure: "interrupted",
        ...restore,
      });
      expect(midApply.notifications).toEqual([
        {
          message: `Could not restore the Git checkpoint: writing the files did not finish and the worktree is not back where it started, so some files may be left changed; undo history was left as it was. ${steps} ${debugHint}`,
          level: "warning",
        },
      ]);

      // Navigation cancelled; the compensating restore (target back to source) fails.
      const compensation = await run(true, (sourceHash) =>
        sourceHash === restore.sourceHash ? { status: "applied" } : { status: "failed" },
      );
      expect(compensation.outcome).toEqual({ status: "rollback_failed", ...restore });
      expect(compensation.notifications).toEqual([
        {
          message: `${verb} navigation was cancelled, but putting the files back failed; they may be left partly ${done}, and undo history was left as it was. ${steps}`,
          level: "error",
        },
      ]);

      // The steps would overwrite the user's own edits: both messages name the copies.
      const savedEdits = "saved-edits";
      const edits = ` The steps overwrite your own later edits to these files; copies that still have them are in ${savedEdits}`;
      const failed = { status: "failed", interrupted: true, savedEdits } as const;
      const midApplyEdited = await run(false, () => failed);
      expect(midApplyEdited.outcome).toEqual({
        status: "git_failed",
        failure: "interrupted",
        ...restore,
        savedEdits,
      });
      expect(midApplyEdited.notifications[0].message).toContain(`${steps}${edits} ${debugHint}`);
      const compensationEdited = await run(true, (sourceHash) =>
        sourceHash === restore.sourceHash ? { status: "applied" } : failed,
      );
      expect(compensationEdited.outcome).toEqual({
        status: "rollback_failed",
        ...restore,
        savedEdits,
      });
      expect(compensationEdited.notifications[0].message).toContain(`${steps}${edits}`);

      // Nothing left changed: no manual steps, just the debug hint.
      const early = await run(false, () => ({ status: "failed" }));
      expect(early.outcome).toEqual({ status: "git_failed", failure: "failed" });
      expect(early.notifications).toEqual([
        { message: `Could not restore the Git checkpoint. ${debugHint}`, level: "warning" },
      ]);
    },
  );
});
