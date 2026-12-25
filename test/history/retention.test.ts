import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionHistoryStore } from "../../src/history/store.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import type { GitRepository, GitRunner } from "../../src/types.js";
import { historyPath, tombstonePath } from "../../src/history/layout.js";
import { expireGitSessionHistories, readRetentionDays } from "../../src/history/retention.js";
import { localRuntimeScope } from "../../src/store/host-identity.js";
import { GcQueue } from "../../src/store/maintenance/gc.js";

const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function sessionHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("expireGitSessionHistories", () => {
  it("cleans up an expired session (refs deleted, history JSON deleted, tombstone written)", async () => {
    const gitDir = await temporaryDirectory("git-expire-1-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "expired-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );

    const deletedRefs: string[] = [];
    const dummyGit: GitRunner = async (args, options) => {
      if (args[0] === "for-each-ref") {
        return {
          stdout: `refs/omp-undo-redo/history/${hash}/chk1/before\0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0\n`,
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "update-ref" && args[1] === "--stdin") {
        deletedRefs.push(options?.stdin ?? "");
        return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    };

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    // Verify history file is deleted
    await expect(stat(historyFile)).rejects.toThrow();

    // Verify tombstone is written
    const tombFile = tombstonePath(repository, sessionId);
    const tombstoneContent = JSON.parse(await readFile(tombFile, "utf8"));
    expect(tombstoneContent).toEqual({
      expired: true,
      sessionHash: hash,
      expiredAt: expect.any(String),
      reason: "age",
    });

    // Verify ref deletion command was sent with expected hash
    expect(
      deletedRefs.some((line) =>
        line.includes(
          `delete refs/omp-undo-redo/history/${hash}/chk1/before a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0`,
        ),
      ),
    ).toBe(true);
  });

  it("preserves active sessions", async () => {
    const gitDir = await temporaryDirectory("git-expire-active-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "active-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    await expireGitSessionHistories(repository, dummyGit, 30, new Set([hash]));

    const metadata = await stat(historyFile);
    expect(metadata.isFile()).toBe(true);
  });

  it("preserves recent sessions", async () => {
    const gitDir = await temporaryDirectory("git-expire-recent-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "recent-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const recentDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: recentDate,
      }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    const metadata = await stat(historyFile);
    expect(metadata.isFile()).toBe(true);
  });

  it("keeps a recent malformed history JSON without crashing", async () => {
    const gitDir = await temporaryDirectory("git-expire-malformed-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "malformed-session";
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(historyFile, "{ invalid json...");

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    const metadata = await stat(historyFile);
    expect(metadata.isFile()).toBe(true);
  });

  it.each([
    ["invalid JSON", "{ invalid json..."],
    ["non-object JSON", "null"],
    ["unparseable lastAccessedAt", JSON.stringify({ lastAccessedAt: "not-a-date" })],
  ])("expires %s by file mtime once stale", async (_name, content) => {
    const gitDir = await temporaryDirectory("git-expire-stale-corrupt-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const historyFile = historyPath(repository, "stale-corrupt");
    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(historyFile, content);
    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    // Fresh mtime: kept.
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());
    expect((await stat(historyFile)).isFile()).toBe(true);

    // Stale mtime: expired with tombstone.
    const fortyDaysAgo = (Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(historyFile, fortyDaysAgo, fortyDaysAgo);
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());
    await expect(stat(historyFile)).rejects.toThrow();
    expect((await stat(tombstonePath(repository, "stale-corrupt"))).isFile()).toBe(true);
  });

  it("ages a future lastAccessedAt by mtime, resetting a future mtime to now", async () => {
    const gitDir = await temporaryDirectory("git-expire-future-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const historyFile = historyPath(repository, "future-dated");
    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const day = 24 * 60 * 60 * 1000;
    await writeFile(
      historyFile,
      JSON.stringify({ lastAccessedAt: new Date(Date.now() + 365 * day).toISOString() }),
    );
    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    // Future mtime too (same fast clock): kept, but its age restarts from now.
    const yearAhead = (Date.now() + 365 * day) / 1000;
    await utimes(historyFile, yearAhead, yearAhead);
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());
    expect((await stat(historyFile)).mtimeMs).toBeLessThanOrEqual(Date.now());

    // Once that mtime is stale, the future lastAccessedAt no longer pins it.
    const fortyDaysAgo = (Date.now() - 40 * day) / 1000;
    await utimes(historyFile, fortyDaysAgo, fortyDaysAgo);
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());
    await expect(stat(historyFile)).rejects.toThrow();
    expect((await stat(tombstonePath(repository, "future-dated"))).isFile()).toBe(true);
  });

  it("falls back to file mtime when lastAccessedAt is missing (v1 schema)", async () => {
    const gitDir = await temporaryDirectory("git-expire-v1-fallback-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "v1-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 1,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
      }),
    );

    // Set mtime to 40 days ago
    const fortyDaysAgo = (Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(historyFile, fortyDaysAgo, fortyDaysAgo);

    const dummyGit: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") return { stdout: "", stderr: "", code: 0 };
      if (args[0] === "update-ref") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    await expect(stat(historyFile)).rejects.toThrow();
  });

  it("preserves history JSON if ref deletion fails (fail closed)", async () => {
    const gitDir = await temporaryDirectory("git-expire-ref-fail-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "ref-fail-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );

    const dummyGit: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") {
        return {
          stdout: `refs/omp-undo-redo/history/${hash}/chk1/before\0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0\n`,
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "update-ref") {
        return { stdout: "", stderr: "fatal: ref deletion error", code: 1 };
      }
      return { stdout: "", stderr: "", code: 0 };
    };

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    const metadata = await stat(historyFile);
    expect(metadata.isFile()).toBe(true);
  });

  it("reads OMP_UNDO_REDO_RETENTION_DAYS as a number, falling back to 2 days", () => {
    // parseInt read "0.5" as 0, which switched retention off.
    expect(readRetentionDays("0.5")).toBe(0.5);
    expect(readRetentionDays("1.5")).toBe(1.5);
    expect(readRetentionDays(" 7 ")).toBe(7);
    expect(readRetentionDays("0")).toBe(0);
    for (const invalid of ["", " ", "7days", "-1", "abc", "Infinity"]) {
      expect(readRetentionDays(invalid)).toBe(2);
    }
  });

  it("skips age expiration when retentionDays=0", async () => {
    const gitDir = await temporaryDirectory("git-expire-zero-retention-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "zero-retention-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

    await expireGitSessionHistories(repository, dummyGit, 0, new Set());

    const metadata = await stat(historyFile);
    expect(metadata.isFile()).toBe(true);
  });

  it("preserves sessions with a fresh cross-process heartbeat marker", async () => {
    const gitDir = await temporaryDirectory("git-expire-heartbeat-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "heartbeat-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );
    // A foreign process holds this session open and beats the marker.
    const markerPath = join(gitDir, "omp-undo-redo", "history", `.active.${hash}`);
    await writeFile(markerPath, "");

    const deletedRefCommands: string[] = [];
    const dummyGit: GitRunner = async (args, options) => {
      if (args[0] === "for-each-ref") {
        return {
          stdout: `refs/omp-undo-redo/history/${hash}/chk1/before\0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0\n`,
          stderr: "",
          code: 0,
        };
      }
      if (args[0] === "update-ref" && args[1] === "--stdin") {
        deletedRefCommands.push(options?.stdin ?? "");
        return { stdout: "", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    };

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    expect((await stat(historyFile)).isFile()).toBe(true);
    await expect(stat(tombstonePath(repository, sessionId))).rejects.toThrow();
    expect(deletedRefCommands).toEqual([]);
  });

  it("expires sessions once their cross-process heartbeat goes stale", async () => {
    const gitDir = await temporaryDirectory("git-expire-beat-stale-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "stale-heartbeat-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: oldDate,
      }),
    );
    const markerPath = join(gitDir, "omp-undo-redo", "history", `.active.${hash}`);
    await writeFile(markerPath, "");
    const stale = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(markerPath, stale, stale);

    const dummyGit: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };

    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    await expect(stat(historyFile)).rejects.toThrow();
    const tombstone = JSON.parse(await readFile(tombstonePath(repository, sessionId), "utf8"));
    expect(tombstone.reason).toBe("age");
    // The sweep prunes the marker whose owner stopped beating.
    await expect(stat(markerPath)).rejects.toThrow();
  });

  // How long a marker nobody beats protects its session: the retention, within
  // 30 minutes and 24 hours.
  it.each([
    { retentionDays: 0.1, markerMinutes: 180, kept: false },
    { retentionDays: 0.1, markerMinutes: 120, kept: true },
    { retentionDays: 0.001, markerMinutes: 40, kept: false },
    { retentionDays: 0.001, markerMinutes: 20, kept: true },
    { retentionDays: 2, markerMinutes: 23 * 60, kept: true },
    { retentionDays: 2, markerMinutes: 25 * 60, kept: false },
  ])(
    "retention of $retentionDays days, marker $markerMinutes min old: kept = $kept",
    async ({ retentionDays, markerMinutes, kept }) => {
      const storeDir = await temporaryDirectory("git-expire-short-");
      const repository: GitRepository = {
        worktree: storeDir,
        gitDir: storeDir,
        commonDir: storeDir,
        storeDir,
      };
      const historyFile = historyPath(repository, "closed-session");
      const historyDir = join(storeDir, "omp-undo-redo", "history");
      await mkdir(historyDir, { recursive: true });
      const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
      await writeFile(historyFile, JSON.stringify({ lastAccessedAt: threeDaysAgo }));
      const markerPath = join(historyDir, `.active.${sessionHash("closed-session")}`);
      await writeFile(markerPath, "");
      const beat = Date.now() / 1000 - markerMinutes * 60;
      await utimes(markerPath, beat, beat);
      const git: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

      await expireGitSessionHistories(repository, git, retentionDays, new Set());

      const left = await stat(historyFile).then(
        () => true,
        () => false,
      );
      expect(left).toBe(kept);
    },
  );

  for (const owner of ["live", "dead"] as const) {
    it(`${owner === "live" ? "keeps" : "expires"} a stale-marker session whose owner pid is ${owner}`, async (ctx) => {
      const runtimeScope = await localRuntimeScope();
      // No scope (e.g. Linux without /proc): markers carry no owner at all.
      if (runtimeScope === null) ctx.skip();
      const gitDir = await temporaryDirectory(`git-expire-owner-${owner}-`);
      const repository: GitRepository = {
        worktree: gitDir,
        gitDir,
        commonDir: gitDir,
        storeDir: gitDir,
      };
      const sessionId = `owner-${owner}-session`;
      const hash = sessionHash(sessionId);
      const historyFile = historyPath(repository, sessionId);
      const historyDir = join(gitDir, "omp-undo-redo", "history");
      await mkdir(historyDir, { recursive: true });
      const threeDaysAgo = Date.now() - 3 * 24 * 60 * 60 * 1000;
      await writeFile(
        historyFile,
        JSON.stringify({
          schemaVersion: 2,
          sessionHash: hash,
          repository,
          checkpoints: [],
          currentIndex: -1,
          lastAccessedAt: new Date(threeDaysAgo).toISOString(),
        }),
      );
      // A suspended (live) owner, or a pid above every OS's pid range.
      const pid = owner === "live" ? process.pid : 2 ** 31 - 4;
      const markerPath = join(historyDir, `.active.${hash}`);
      await writeFile(markerPath, JSON.stringify({ pid, runtimeScope }));
      await utimes(markerPath, threeDaysAgo / 1000, threeDaysAgo / 1000);

      const deletedRefCommands: string[] = [];
      const dummyGit: GitRunner = async (args, options) => {
        if (args[0] === "for-each-ref") {
          return {
            stdout: `refs/omp-undo-redo/history/${hash}/chk1/before\0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0\n`,
            stderr: "",
            code: 0,
          };
        }
        if (args[0] === "update-ref" && args[1] === "--stdin") {
          deletedRefCommands.push(options?.stdin ?? "");
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const removed = await expireGitSessionHistories(repository, dummyGit, 2, new Set());

      if (owner === "live") {
        expect(removed).toBe(0);
        expect(deletedRefCommands).toEqual([]);
        expect((await stat(historyFile)).isFile()).toBe(true);
        await expect(stat(tombstonePath(repository, sessionId))).rejects.toThrow();
        // pruneStaleHeartbeats keeps a live owner's marker too.
        expect((await stat(markerPath)).isFile()).toBe(true);
      } else {
        expect(removed).toBe(1);
        expect(deletedRefCommands).toHaveLength(1);
        await expect(stat(historyFile)).rejects.toThrow();
        await expect(stat(markerPath)).rejects.toThrow();
      }
    });
  }

  it("keeps original git checkpoint coordinates on disk when refs are missing at resume", async () => {
    const gitDir = await temporaryDirectory("git-resume-nopersist-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "nopersist-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const refPrefix = `refs/omp-undo-redo/history/${hash}/`;
    const beforeHash = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
    const afterHash = "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0a1";
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 3,
        sessionHash: hash,
        repository,
        checkpoints: [
          {
            kind: "git",
            beforeHash,
            afterHash,
            beforeRef: `${refPrefix}chk1/before`,
            afterRef: `${refPrefix}chk1/after`,
            parentLeafId: "prompt",
            leafId: "response",
          },
        ],
        currentIndex: 0,
      }),
    );

    // Refs are gone (concurrent expiration deleted them mid-resume).
    const dummyGit: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };
    const dummyReader = {
      getLeafId: () => "response",
      getBranch: () => [
        { id: "prompt", parentId: null, type: "message", message: { role: "user" } },
        { id: "response", parentId: "prompt", type: "message", message: { role: "assistant" } },
      ],
      getEntry: (id: string) =>
        id === "prompt" || id === "response"
          ? { id, parentId: id === "prompt" ? null : "prompt", type: "message" }
          : undefined,
    };

    const { SessionHistoryStore } = await import("../../src/history/store.js");
    const store = new SessionHistoryStore(sessionId, repository, dummyGit);

    const result = await store.load(dummyReader);
    expect(result.status).toBe("loaded");
    if (result.status !== "loaded") return;
    // Runtime view degrades gracefully to navigation-only checkpoints...
    expect(result.state.checkpoints).toEqual([
      {
        kind: "session",
        reason: "resumed_checkpoint_unavailable",
        parentLeafId: "prompt",
        leafId: "response",
      },
    ]);

    // ...but the stored document keeps the original coordinates, so the loss
    // never becomes durable through load itself.
    const raw = JSON.parse(await readFile(historyFile, "utf8"));
    expect(raw.schemaVersion).toBe(3);
    expect(typeof raw.lastAccessedAt).toBe("string");
    expect(raw.checkpoints).toEqual([
      {
        kind: "git",
        beforeHash,
        afterHash,
        beforeRef: `${refPrefix}chk1/before`,
        afterRef: `${refPrefix}chk1/after`,
        parentLeafId: "prompt",
        leafId: "response",
      },
    ]);

    // Loading also left a cross-process heartbeat for this session.
    const markerPath = join(gitDir, "omp-undo-redo", "history", `.active.${hash}`);
    expect((await stat(markerPath)).isFile()).toBe(true);
  });

  it("removes a history JSON that coexists with its tombstone (residue cleanup)", async () => {
    const gitDir = await temporaryDirectory("git-residue-cleanup-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "residue-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    // A concurrent load rewrote the file after the sweep completed: fresh
    // timestamp, no owner. The tombstone must stay authoritative regardless
    // of the JSON's age.
    await writeFile(
      historyFile,
      JSON.stringify({
        schemaVersion: 2,
        sessionHash: hash,
        repository,
        checkpoints: [],
        currentIndex: -1,
        lastAccessedAt: new Date().toISOString(),
      }),
    );
    const tombstoneFile = tombstonePath(repository, sessionId);
    await writeFile(
      tombstoneFile,
      JSON.stringify({
        expired: true,
        sessionHash: hash,
        expiredAt: new Date().toISOString(),
        reason: "age",
      }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    await expect(stat(historyFile)).rejects.toThrow();
    expect((await stat(tombstoneFile)).isFile()).toBe(true);
  });

  it("keeps a tombstoned history JSON while its owner has a fresh heartbeat", async () => {
    const gitDir = await temporaryDirectory("git-residue-live-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "residue-live-session";
    const hash = sessionHash(sessionId);
    const historyFile = historyPath(repository, sessionId);
    const dir = join(gitDir, "omp-undo-redo", "history");

    await mkdir(dir, { recursive: true });
    await writeFile(historyFile, JSON.stringify({ schemaVersion: 2, sessionHash: hash }));
    await writeFile(join(dir, `.active.${hash}`), "");
    await writeFile(
      tombstonePath(repository, sessionId),
      JSON.stringify({
        expired: true,
        sessionHash: hash,
        expiredAt: new Date().toISOString(),
        reason: "age",
      }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    await expireGitSessionHistories(repository, dummyGit, 30, new Set());

    expect((await stat(historyFile)).isFile()).toBe(true);
  });

  it("first save leaves a heartbeat so a sweep cannot expire the new history", async () => {
    const gitDir = await temporaryDirectory("git-save-heartbeat-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "save-heartbeat-session";
    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    await new SessionHistoryStore(sessionId, repository, dummyGit).save({
      checkpoints: [
        {
          kind: "session",
          reason: "resumed_checkpoint_unavailable",
          parentLeafId: null,
          leafId: null,
        },
      ],
      currentIndex: 0,
    });
    const marker = join(gitDir, "omp-undo-redo", "history", `.active.${sessionHash(sessionId)}`);
    expect((await stat(marker)).isFile()).toBe(true);
  });

  it("clears a superseded tombstone when the session saves again", async () => {
    const gitDir = await temporaryDirectory("git-tombstone-clear-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const sessionId = "revived-session";
    const hash = sessionHash(sessionId);

    await mkdir(join(gitDir, "omp-undo-redo", "history"), { recursive: true });
    const tombstoneFile = tombstonePath(repository, sessionId);
    await writeFile(
      tombstoneFile,
      JSON.stringify({
        expired: true,
        sessionHash: hash,
        expiredAt: new Date().toISOString(),
        reason: "age",
      }),
    );

    const dummyGit: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") return { stdout: "", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    };
    const { SessionHistoryStore } = await import("../../src/history/store.js");
    const store = new SessionHistoryStore(sessionId, repository, dummyGit);

    // A live owner saving new history supersedes the earlier expiration.
    await store.save({
      checkpoints: [
        {
          kind: "session",
          reason: "resumed_checkpoint_unavailable",
          parentLeafId: null,
          leafId: null,
        },
      ],
      currentIndex: 0,
    });
    await expect(stat(tombstoneFile)).rejects.toThrow();

    // The next resume loads the new history instead of reporting expired.
    const dummyReader = {
      getLeafId: () => null,
      getBranch: () => [],
      getEntry: () => undefined,
    };
    await expect(store.load(dummyReader)).resolves.toEqual({
      status: "loaded",
      state: {
        checkpoints: [
          {
            kind: "session",
            reason: "resumed_checkpoint_unavailable",
            parentLeafId: null,
            leafId: null,
          },
        ],
        currentIndex: 0,
      },
    });
  });

  it("prunes tombstones older than 2x retentionDays", async () => {
    const gitDir = await temporaryDirectory("git-prune-tombstone-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const historyDir = join(gitDir, "omp-undo-redo", "history");
    await mkdir(historyDir, { recursive: true });

    const sessionId = "old-tombstone";
    const hash = sessionHash(sessionId);
    const tombFile = join(historyDir, `${hash}.expired.json`);
    const expiredAt = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(
      tombFile,
      JSON.stringify({ expired: true, sessionHash: hash, expiredAt, reason: "age" }),
    );

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    await expireGitSessionHistories(repository, dummyGit, 2, () => new Set());
    await expect(stat(tombFile)).rejects.toThrow();
  });

  it("removes temp files left by a killed write once older than 24 h, even with retention off", async () => {
    const gitDir = await temporaryDirectory("git-prune-tmp-");
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    const historyDir = join(gitDir, "omp-undo-redo", "history");
    await mkdir(historyDir, { recursive: true });
    const hash = sessionHash("killed-write");
    const stale = join(historyDir, `.${hash}.json.dead.tmp`);
    const staleBeat = join(historyDir, `.active.${hash}.dead.tmp`);
    const fresh = join(historyDir, `.${hash}.json.inflight.tmp`);
    for (const path of [stale, staleBeat, fresh]) await writeFile(path, "{");
    const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
    await utimes(stale, twoDaysAgo, twoDaysAgo);
    await utimes(staleBeat, twoDaysAgo, twoDaysAgo);

    const dummyGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    await expireGitSessionHistories(repository, dummyGit, 0, () => new Set());

    await expect(stat(stale)).rejects.toThrow();
    await expect(stat(staleBeat)).rejects.toThrow();
    await expect(stat(fresh)).resolves.toBeTruthy();
  });

  describe("refs with no history JSON", () => {
    const OLD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
    const day = 24 * 60 * 60;

    async function setup(prefix: string) {
      const gitDir = await temporaryDirectory(prefix);
      const repository: GitRepository = {
        worktree: gitDir,
        gitDir,
        commonDir: gitDir,
        storeDir: gitDir,
      };
      const deleted: string[] = [];
      const run =
        (refs: { entry: string; seconds?: number }[]): GitRunner =>
        async (args, options) => {
          if (args[0] === "for-each-ref") {
            return { stdout: refs.map(({ entry }) => `${entry}\n`).join(""), stderr: "", code: 0 };
          }
          if (args[0] === "rev-list") {
            const asked = options?.stdin?.split("\n") ?? [];
            const dated = refs
              .map(({ entry, seconds }) => ({ seconds, hash: entry.split("\0")[1] }))
              .filter(({ seconds, hash }) => seconds !== undefined && asked.includes(hash))
              .map(({ seconds, hash }) => `${seconds} ${hash}\n`);
            return { stdout: dated.join(""), stderr: "", code: 0 };
          }
          if (args[0] === "update-ref") deleted.push(options?.stdin ?? "");
          return { stdout: "", stderr: "", code: 0 };
        };
      return { repository, deleted, run };
    }

    const secondsAgo = (ageDays: number) => Math.floor(Date.now() / 1000 - ageDays * day);
    /** One object id per age, so a commit has one date. */
    const objectId = (ageDays: number) => `${ageDays}`.padStart(40, "a");
    const line = (hash: string, ageDays: number) => ({
      entry: `refs/omp-undo-redo/history/${hash}/c1/before\0${objectId(ageDays)}`,
      seconds: secondsAgo(ageDays),
    });

    /** A real bare store. `seed` gives `name`'s session one ref to a commit
     *  dated `ageDays` ago; its ref file gets the same age. */
    async function realStore(prefix: string) {
      const { repository } = await setup(prefix);
      const { storeDir } = repository;
      execFileSync("git", ["init", "--bare", "-q", storeDir]);
      const git = createGitRunner(storeDir, { env: { GIT_DIR: storeDir } });
      const tree = (await git(["mktree"], { stdin: "" })).stdout.trim();
      const seed = async (name: string, ageDays: number, side = "before") => {
        const hash = sessionHash(name);
        const ref = `refs/omp-undo-redo/history/${hash}/c1/${side}`;
        const date = `${secondsAgo(ageDays)} +0000`;
        const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
        const commit = execFileSync("git", [...identity, "commit-tree", tree, "-m", name + side], {
          env: {
            ...process.env,
            GIT_DIR: storeDir,
            GIT_COMMITTER_DATE: date,
            GIT_AUTHOR_DATE: date,
          },
        })
          .toString()
          .trim();
        await git(["update-ref", ref, commit]);
        await utimes(join(storeDir, ref), secondsAgo(ageDays), secondsAgo(ageDays));
        return { hash, commit, refFile: join(storeDir, ref) };
      };
      const breakCommit = async (commit: string, damage: string) => {
        const object = join(storeDir, "objects", commit.slice(0, 2), commit.slice(2));
        await rm(object);
        if (damage === "empty") await writeFile(object, "");
      };
      const sessionsLeft = async () =>
        (await git(["for-each-ref", "--format=%(refname)"])).stdout
          .split("\n")
          .filter(Boolean)
          .map((ref) => ref.split("/")[3])
          .sort();
      return { repository, git, seed, breakCommit, sessionsLeft };
    }

    it("deletes refs whose newest commit is past retention, even with no history directory", async () => {
      const { repository, deleted, run } = await setup("orphan-old-");
      const hash = sessionHash("orphan");
      const removed = await expireGitSessionHistories(
        repository,
        run([line(hash, 40), line(hash, 35)]),
        30,
        new Set(),
      );
      expect(removed).toBe(1);
      expect(deleted.join("")).toContain(
        `delete refs/omp-undo-redo/history/${hash}/c1/before ${objectId(40)}`,
      );
    });

    it("keeps a set with any recent ref, an unknown date, a live heartbeat or an active session", async () => {
      const { repository, deleted, run } = await setup("orphan-keep-");
      const recent = sessionHash("recent");
      const undated = sessionHash("undated");
      const beating = sessionHash("beating");
      const active = sessionHash("active");
      const historyDir = join(repository.storeDir, "omp-undo-redo", "history");
      await mkdir(historyDir, { recursive: true });
      await writeFile(join(historyDir, `.active.${beating}`), "");
      const removed = await expireGitSessionHistories(
        repository,
        run([
          line(recent, 40),
          line(recent, 1),
          { entry: `refs/omp-undo-redo/history/${undated}/c1/before\0${OLD}` },
          line(beating, 40),
          line(active, 40),
        ]),
        30,
        new Set([active]),
      );
      expect(removed).toBe(0);
      expect(deleted).toEqual([]);
    });

    it("leaves refs alone when a history JSON exists", async () => {
      const { repository, deleted, run } = await setup("orphan-json-");
      const hash = sessionHash("has-json");
      const historyDir = join(repository.storeDir, "omp-undo-redo", "history");
      await mkdir(historyDir, { recursive: true });
      // Unparseable JSON with a fresh mtime: not yet expired, and its refs are not orphans.
      await writeFile(join(historyDir, `${hash}.json`), "{");
      await expireGitSessionHistories(repository, run([line(hash, 40)]), 30, new Set());
      expect(deleted).toEqual([]);
    });

    it("deletes nothing when any listing entry is malformed, even for an otherwise old session", async () => {
      const { repository, deleted, run } = await setup("orphan-malformed-");
      const hash = sessionHash("malformed");
      const prefix = `refs/omp-undo-redo/history/${hash}/c2/before`;
      for (const bad of [
        `${prefix}`, // no object name field
        `${prefix}\0`, // empty object name
        `${prefix}\0not-a-hash`,
        `${prefix}\0${OLD}\0extra`,
      ]) {
        const removed = await expireGitSessionHistories(
          repository,
          run([line(hash, 40), { entry: bad, seconds: secondsAgo(40) }]),
          30,
          new Set(),
        );
        expect(removed).toBe(0);
      }
      expect(deleted).toEqual([]);
    });

    it("works against real git: old snapshot commit swept, fresh one kept", async () => {
      const { repository, git, seed, sessionsLeft } = await realStore("orphan-real-");
      // The commit date decides, not the ref file's age.
      await utimes((await seed("real-stale", 40)).refFile, new Date(), new Date());
      const fresh = await seed("real-fresh", 1);

      expect(await expireGitSessionHistories(repository, git, 30, new Set())).toBe(1);
      expect(await sessionsLeft()).toEqual([fresh.hash]);
    });

    it.each(["missing", "empty"])(
      "real git: a %s commit neither blocks other sessions' expiry nor pins its own",
      async (damage) => {
        const { repository, git, seed, breakCommit, sessionsLeft } = await realStore(
          `damaged-${damage}-`,
        );
        const historyDir = join(repository.storeDir, "omp-undo-redo", "history");
        await mkdir(historyDir, { recursive: true });
        const withJson = async (session: { hash: string }, ageDays: number) => {
          const lastAccessedAt = new Date(Date.now() - ageDays * day * 1000).toISOString();
          await writeFile(
            join(historyDir, `${session.hash}.json`),
            JSON.stringify({ lastAccessedAt }),
          );
        };
        await withJson(await seed("healthy-stale", 40), 40);
        await seed("healthy-stale-orphan", 40);
        const kept = [await seed("healthy-fresh", 1), await seed("healthy-fresh-orphan", 1)];
        await withJson(kept[0], 1);
        const damagedStale = await seed("damaged-stale", 40);
        await withJson(damagedStale, 40);
        const damagedFresh = await seed("damaged-fresh", 1);
        await withJson(damagedFresh, 1);
        const damagedStaleOrphan = await seed("damaged-stale-orphan", 40);
        // May be a first save still in flight: its age is its ref file's.
        const damagedFreshOrphan = await seed("damaged-fresh-orphan", 1);
        kept.push(damagedFresh, damagedFreshOrphan);
        for (const session of [damagedStale, damagedFresh, damagedStaleOrphan, damagedFreshOrphan])
          await breakCommit(session.commit, damage);

        expect(await expireGitSessionHistories(repository, git, 30, new Set())).toBe(4);
        expect(await sessionsLeft()).toEqual(kept.map(({ hash }) => hash).sort());
      },
    );

    it.each(["missing", "empty"])(
      "real git: the gc frees expired snapshots once a %s commit's session is gone",
      async (damage) => {
        const { repository, git, seed, breakCommit } = await realStore(`damaged-gc-${damage}-`);
        const stale = await seed("gc-stale", 40);
        const live = await seed("gc-live", 1);
        const healthySide = await seed("gc-damaged", 40);
        await breakCommit((await seed("gc-damaged", 40, "after")).commit, damage);
        // Past the gc's one-hour prune window.
        const objects = join(repository.storeDir, "objects");
        const old = new Date(Date.now() - 40 * day * 1000);
        for (const name of await readdir(objects, { recursive: true }))
          await utimes(join(objects, name), old, old);

        // An earlier sweep's gc: it fails on the damaged ref, but packs the others.
        const gcQueue = new GcQueue((cwd, env) => createGitRunner(cwd, { env }));
        await gcQueue.schedule(repository);
        await expect(stat(healthySide.refFile)).rejects.toMatchObject({ code: "ENOENT" });

        expect(await expireGitSessionHistories(repository, git, 30, new Set())).toBe(2);
        await gcQueue.schedule(repository);
        expect((await git(["cat-file", "-e", stale.commit])).code).not.toBe(0);
        expect((await git(["cat-file", "-e", live.commit])).code).toBe(0);
      },
    );
  });
});

describe("SessionHistoryStore size bound and checkpoint shape", () => {
  const entry = (id: string) => ({ id, parentId: null, type: "message" });
  const reader = (ids: string[]) => ({
    getLeafId: () => ids.at(-1) ?? null,
    getBranch: () => [],
    getEntry: (id: string) => (ids.includes(id) ? entry(id) : undefined),
  });
  const noGit: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });

  async function setup(prefix: string, sessionId: string) {
    const gitDir = await temporaryDirectory(prefix);
    const repository: GitRepository = {
      worktree: gitDir,
      gitDir,
      commonDir: gitDir,
      storeDir: gitDir,
    };
    return { repository, hash: sessionHash(sessionId) };
  }

  it("saves git checkpoints without a repository and load supplies the live one", async () => {
    const sessionId = "shape-session";
    const { repository, hash } = await setup("git-shape-", sessionId);
    const refPrefix = `refs/omp-undo-redo/history/${hash}/`;
    const beforeHash = "a".repeat(40);
    const afterHash = "b".repeat(40);
    const git: GitRunner = async (args) => ({
      stdout:
        args[0] === "for-each-ref"
          ? `${refPrefix}c/before\0${beforeHash}\n${refPrefix}c/after\0${afterHash}\n`
          : "",
      stderr: "",
      code: 0,
    });
    const store = new SessionHistoryStore(sessionId, repository, git);
    const checkpoint = {
      kind: "git" as const,
      repository,
      beforeHash,
      afterHash,
      beforeRef: `${refPrefix}c/before`,
      afterRef: `${refPrefix}c/after`,
      parentLeafId: null,
      leafId: "r",
    };
    await store.save({ checkpoints: [checkpoint], currentIndex: 0 });

    const raw = JSON.parse(await readFile(historyPath(repository, sessionId), "utf8"));
    expect(raw.checkpoints[0]).not.toHaveProperty("repository");
    const loaded = await store.load(reader(["r"]));
    expect(loaded).toEqual({
      status: "loaded",
      state: { checkpoints: [checkpoint], currentIndex: 0 },
    });
  });

  it.each([-1, 0, 50, 99])(
    "trims to the cap and keeps the current checkpoint loadable (currentIndex %i)",
    async (currentIndex) => {
      const sessionId = `cap-session-${currentIndex}`;
      const { repository } = await setup("git-cap-", sessionId);
      const store = new SessionHistoryStore(sessionId, repository, noGit);
      // ~100 KB per row: only about 40 of the 100 fit under the 4 MiB cap.
      const padding = "x".repeat(50_000);
      const checkpoints = Array.from({ length: 100 }, (_, index) => ({
        kind: "session" as const,
        reason: "resumed_checkpoint_unavailable" as const,
        parentLeafId: `p${index}-${padding}`,
        leafId: `l${index}-${padding}`,
      }));
      await store.save({ checkpoints, currentIndex });

      expect((await stat(historyPath(repository, sessionId))).size).toBeLessThanOrEqual(
        4 * 1024 * 1024,
      );
      const loaded = await store.load(
        reader(checkpoints.flatMap((checkpoint) => [checkpoint.parentLeafId, checkpoint.leafId])),
      );
      expect(loaded.status).toBe("loaded");
      if (loaded.status !== "loaded") return;
      const { checkpoints: kept, currentIndex: keptIndex } = loaded.state;
      expect(kept.length).toBeLessThan(checkpoints.length);
      // The kept rows are one contiguous run of the originals...
      const offset = checkpoints.findIndex((checkpoint) => checkpoint.leafId === kept[0].leafId);
      expect(kept).toEqual(checkpoints.slice(offset, offset + kept.length));
      // ...whose index still names the same current checkpoint (or "all undone").
      expect(offset + keptIndex).toBe(currentIndex);
      if (currentIndex >= 0) expect(kept[keptIndex]).toEqual(checkpoints[currentIndex]);
    },
  );

  it("keeps the stored file when a load fails transiently instead of overwriting it", async () => {
    const sessionId = "transient-load-session";
    const { repository, hash } = await setup("git-transient-", sessionId);
    const refPrefix = `refs/omp-undo-redo/history/${hash}/`;
    const beforeHash = "a".repeat(40);
    const afterHash = "b".repeat(40);
    const git: GitRunner = async (args) => ({
      stdout:
        args[0] === "for-each-ref"
          ? `${refPrefix}c/before\0${beforeHash}\n${refPrefix}c/after\0${afterHash}\n`
          : "",
      stderr: "",
      code: 0,
    });
    const failingGit: GitRunner = async () => ({ stdout: "", stderr: "timeout", code: 1 });
    const checkpoint = {
      kind: "git" as const,
      repository,
      beforeHash,
      afterHash,
      beforeRef: `${refPrefix}c/before`,
      afterRef: `${refPrefix}c/after`,
      parentLeafId: null,
      leafId: "r",
    };
    await new SessionHistoryStore(sessionId, repository, git).save({
      checkpoints: [checkpoint],
      currentIndex: 0,
    });

    const failing = new SessionHistoryStore(sessionId, repository, failingGit);
    expect(await failing.load(reader(["r", "n"]))).toEqual({
      status: "unavailable",
      reason: "unusable",
    });
    const rebuilt = {
      kind: "session" as const,
      reason: "resumed_checkpoint_unavailable" as const,
      parentLeafId: "r",
      leafId: "n",
    };
    await expect(failing.save({ checkpoints: [rebuilt], currentIndex: 0 })).rejects.toThrow();
    await expect(failing.save({ checkpoints: [], currentIndex: -1 })).rejects.toThrow();

    const loaded = await new SessionHistoryStore(sessionId, repository, git).load(reader(["r"]));
    expect(loaded).toEqual({
      status: "loaded",
      state: { checkpoints: [checkpoint], currentIndex: 0 },
    });
  });

  it("still lets a corrupt history be replaced", async () => {
    const sessionId = "corrupt-load-session";
    const { repository } = await setup("git-corrupt-", sessionId);
    await mkdir(join(repository.storeDir, "omp-undo-redo", "history"), { recursive: true });
    await writeFile(historyPath(repository, sessionId), "{corrupted");
    const store = new SessionHistoryStore(sessionId, repository, noGit);
    expect(await store.load(reader(["r"]))).toMatchObject({ reason: "unusable" });
    const row = {
      kind: "session" as const,
      reason: "resumed_checkpoint_unavailable" as const,
      parentLeafId: null,
      leafId: "r",
    };
    await store.save({ checkpoints: [row], currentIndex: 0 });
    expect(await store.load(reader(["r"]))).toEqual({
      status: "loaded",
      state: { checkpoints: [row], currentIndex: 0 },
    });
  });
});
