import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { historyPath } from "../../src/history/layout.js";
import { parseHistory } from "../../src/history/codec.js";
import { SessionHistoryStore } from "../../src/history/store.js";
import type { GitRepository, GitRunner, SessionEntryLike } from "../../src/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("history codec", () => {
  it("loads a checkpoint reason written by a newer version as unavailable", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "history-codec-"));
    temporaryDirectories.push(gitDir);
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "future-reason-session";
    const hash = createHash("sha256").update(sessionId).digest("hex");
    const refPrefix = `refs/omp-undo-redo/history/${hash}/`;
    const beforeHash = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
    const afterHash = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0a1";
    const gitRow = {
      kind: "git",
      beforeHash,
      afterHash,
      beforeRef: `${refPrefix}chk1/before`,
      afterRef: `${refPrefix}chk1/after`,
      parentLeafId: "p2",
      leafId: "r2",
    };
    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(
      historyPath(repository, sessionId),
      JSON.stringify({
        schemaVersion: 3,
        sessionHash: hash,
        repository,
        checkpoints: [
          { kind: "session", reason: "some_future_reason", parentLeafId: "p1", leafId: "r1" },
          gitRow,
        ],
        currentIndex: 1,
      }),
    );
    const git: GitRunner = async (args) =>
      args[0] === "for-each-ref"
        ? {
            stdout: `${gitRow.beforeRef}\0${beforeHash}\n${gitRow.afterRef}\0${afterHash}\n`,
            stderr: "",
            code: 0,
          }
        : { stdout: "", stderr: "", code: 0 };
    const ids = ["p1", "r1", "p2", "r2"];
    const entries = ids.map((id, index) => ({
      id,
      parentId: index === 0 ? null : ids[index - 1]!,
      type: "message",
      message: { role: id.startsWith("p") ? "user" : "assistant" },
    }));
    const reader = {
      getLeafId: () => "r2",
      getBranch: () => entries,
      getEntry: (id: string) => entries.find((entry) => entry.id === id),
    };

    const result = await new SessionHistoryStore(sessionId, repository, git).load(reader);

    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    expect(result.state.currentIndex).toBe(1);
    expect(result.state.checkpoints).toEqual([
      {
        kind: "session",
        reason: "resumed_checkpoint_unavailable",
        parentLeafId: "p1",
        leafId: "r1",
      },
      { ...gitRow, repository },
    ]);
    // The load's lastAccessedAt write-back keeps the newer version's reason.
    const onDisk = JSON.parse(await readFile(historyPath(repository, sessionId), "utf8"));
    expect(typeof onDisk.lastAccessedAt).toBe("string");
    expect(onDisk.checkpoints).toEqual([
      { kind: "session", reason: "some_future_reason", parentLeafId: "p1", leafId: "r1" },
      gitRow,
    ]);
  });

  it("never overwrites a history file written by a newer schema", async () => {
    const gitDir = await mkdtemp(join(tmpdir(), "history-codec-"));
    temporaryDirectories.push(gitDir);
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "future-schema-session";
    const path = historyPath(repository, sessionId);
    const content = JSON.stringify({
      schemaVersion: 4,
      sessionHash: createHash("sha256").update(sessionId).digest("hex"),
      repository,
      checkpoints: [],
      currentIndex: -1,
    });
    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(path, content);
    const git: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    const store = new SessionHistoryStore(sessionId, repository, git);
    const reader = { getLeafId: () => null, getBranch: () => [], getEntry: () => undefined };

    await expect(store.load(reader)).resolves.toEqual({
      status: "unavailable",
      reason: "unusable",
    });
    await expect(
      store.save({
        checkpoints: [
          {
            kind: "session",
            reason: "resumed_checkpoint_unavailable",
            parentLeafId: null,
            leafId: "r1",
          },
        ],
        currentIndex: 0,
      }),
    ).rejects.toThrow("refusing to overwrite");
    expect(await readFile(path, "utf8")).toBe(content);
  });
});

describe("parseHistory ref names", () => {
  const sessionId = "ref-name-session";
  const hash = createHash("sha256").update(sessionId).digest("hex");
  const prefix = `refs/omp-undo-redo/history/${hash}/`;
  const objectId = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  const repository: GitRepository = { worktree: "w", gitDir: "g", commonDir: "g", storeDir: "s" };
  const parse = (checkpointId: string, suffix = "") => {
    const before = `${prefix}${checkpointId}/before${suffix}`;
    return parseHistory(
      {
        schemaVersion: 3,
        sessionHash: hash,
        repository,
        checkpoints: [
          {
            kind: "git",
            beforeHash: objectId,
            afterHash: objectId,
            beforeRef: before,
            afterRef: before.replace(/\/before$/, "/after"),
            parentLeafId: null,
            leafId: "r1",
          },
        ],
        currentIndex: 0,
      },
      sessionId,
      repository,
    );
  };

  it("accepts current and older checkpoint ids", () => {
    expect(parse("0123456789abcdef")).not.toBeNull();
    expect(parse("123e4567-e89b-42d3-a456-426614174000")).not.toBeNull();
  });

  it("rejects a ref name that would inject update-ref --stdin commands", () => {
    expect(
      parse(`x\ndelete refs/omp-undo-redo/v2/o/c/before ${objectId}\nupdate ${prefix}y`),
    ).toBeNull();
    expect(parse(`x ${objectId}`)).toBeNull();
    expect(parse("a/b")).toBeNull();
    expect(parse("")).toBeNull();
    // `$` must not match before a trailing newline (the afterRef replace misses it too).
    expect(parse("0123456789abcdef", "\n")).toBeNull();
  });
});

describe("empty history load after session_exit", () => {
  async function loadEmpty(entries: SessionEntryLike[], leafId: string | null) {
    const gitDir = await mkdtemp(join(tmpdir(), "history-exit-"));
    temporaryDirectories.push(gitDir);
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "exit-session";
    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(
      historyPath(repository, sessionId),
      JSON.stringify({
        schemaVersion: 3,
        sessionHash: createHash("sha256").update(sessionId).digest("hex"),
        repository,
        checkpoints: [],
        currentIndex: -1,
      }),
    );
    const git: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    return new SessionHistoryStore(sessionId, repository, git).load({
      getLeafId: () => leafId,
      getBranch: () => entries,
      getEntry: (id: string) => entries.find((entry) => entry.id === id),
    });
  }
  // Literal, not SESSION_EXIT_CUSTOM_TYPE: pins the value hosts actually write.
  const exit = (id: string, parentId: string | null): SessionEntryLike => ({
    id,
    parentId,
    type: "custom",
    customType: "session_exit",
  });

  it("loads when only session_exit entries sit above the empty root", async () => {
    await expect(loadEmpty([exit("x1", null), exit("x2", "x1")], "x2")).resolves.toEqual({
      status: "loaded",
      state: { checkpoints: [], currentIndex: -1 },
    });
  });

  it("rejects when a session_exit leaf hides real conversation", async () => {
    const prompt: SessionEntryLike = {
      id: "p1",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    await expect(loadEmpty([prompt, exit("x1", "p1")], "x1")).resolves.toEqual({
      status: "unavailable",
      reason: "unusable",
    });
  });

  it("terminates and fails closed on a session_exit parent cycle", async () => {
    await expect(loadEmpty([exit("x1", "x2"), exit("x2", "x1")], "x1")).resolves.toEqual({
      status: "unavailable",
      reason: "unusable",
    });
  });
});
