import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CheckpointOwnerRegistry,
  classifyCheckpointOwner,
  parseCheckpointOwnerLease,
  parseCheckpointOwnerRef,
} from "../../src/store/owners.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { finishAfterTurn } from "../../src/snapshot/capture.js";
import { SessionNavigation } from "../../src/session/navigation.js";
import type { GitRepository, GitRunner, NavigationPort } from "../../src/types.js";
import {
  defaultPool,
  gitRepository,
  prepareBeforeTurn,
  privateRefs,
  snapshotEnv,
} from "../helpers/index.js";
import { HISTORY_REF_ROOT } from "../../src/store/refs.js";
import { storeEnv } from "../../src/store/git-store.js";
import { resolvePersistentHostId, resolveRuntimeScope } from "../../src/store/host-identity.js";
import {
  releasePendingCheckpoint,
  retainCheckpointForResume,
} from "../../src/snapshot/checkpoint-refs.js";

const ownerA = "11111111-1111-4111-8111-111111111111";
const ownerB = "22222222-2222-4222-8222-222222222222";
const hostA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionHash = "a".repeat(64);
const runtimeScope = "c".repeat(64);
const checkpointId = "33333333-3333-4333-8333-333333333333";
const compactId = "0123456789abcdef";
const objectHash = "b".repeat(40);

function lease(ownerId: string, hostId = hostA, pid = 1234): string {
  return JSON.stringify({
    schemaVersion: 1,
    ownerId,
    hostId,
    hostname: "test-host",
    runtimeScope,
    pid,
    startedAt: "2026-07-31T00:00:00.000Z",
  });
}

async function makeRepository(parent = tmpdir()): Promise<{
  cwd: string;
  commonDir: string;
  git: GitRunner;
  repository: GitRepository;
}> {
  const cwd = await mkdtemp(join(parent, "omp-owner-repo-"));
  const git = createGitRunner(cwd);
  expect((await git(["init", "-q"])).code).toBe(0);
  expect((await git(["config", "core.autocrlf", "false"])).code).toBe(0);
  await writeFile(join(cwd, "tracked.txt"), "before\n");
  expect((await git(["add", "tracked.txt"])).code).toBe(0);
  expect(
    (
      await git([
        "-c",
        "user.name=owner-test",
        "-c",
        "user.email=owner-test@local",
        "commit",
        "-qm",
        "base",
      ])
    ).code,
  ).toBe(0);
  const commonDirResult = await git(["rev-parse", "--git-common-dir"]);
  expect(commonDirResult.code).toBe(0);
  const commonDir = resolve(cwd, commonDirResult.stdout.trim());
  return {
    cwd,
    commonDir,
    git,
    repository: { commonDir, gitDir: commonDir, worktree: cwd, storeDir: commonDir },
  };
}

describe("checkpoint owner boundaries", () => {
  it("accepts only canonical v2 refs and full object IDs", () => {
    expect(parseCheckpointOwnerRef(`refs/omp-undo-redo/v2/${ownerA}/${compactId}/before`)).toEqual({
      ownerId: ownerA,
      checkpointId: compactId,
      phase: "before",
    });
    expect(
      parseCheckpointOwnerRef(
        `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`,
      ),
    ).toEqual({ ownerId: ownerA, checkpointId, phase: "before" });
    expect(
      parseCheckpointOwnerRef(`refs/omp-undo-redo/v2/${ownerA}/${checkpointId}/after`),
    ).toBeNull();
    expect(
      parseCheckpointOwnerRef(`refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${compactId}/after`),
    ).toBeNull();
    expect(
      parseCheckpointOwnerRef(`refs/omp-undo-redo/${sessionHash}/${checkpointId}/before`),
    ).toBeNull();
    expect(
      parseCheckpointOwnerRef(
        `refs/omp-undo-redo/v3/${ownerA}/${sessionHash}/${checkpointId}/before`,
      ),
    ).toBeNull();
    expect(
      parseCheckpointOwnerRef(`refs/omp-undo-redo/v2/${ownerA}/../${checkpointId}/before`),
    ).toBeNull();
    expect(parseCheckpointOwnerRef(`refs/omp-undo-redo/v2/${ownerA}/../before`)).toBeNull();
  });

  it("rejects malformed or mismatched lease metadata", () => {
    expect(parseCheckpointOwnerLease(`${ownerA}.json`, lease(ownerB))).toBeNull();
    expect(
      parseCheckpointOwnerLease(
        `${ownerA}.json`,
        JSON.stringify({ ...JSON.parse(lease(ownerA)), extra: true }),
      ),
    ).toBeNull();
    expect(
      parseCheckpointOwnerLease(
        `${ownerA}.json`,
        JSON.stringify({ ...JSON.parse(lease(ownerA)), pid: 0 }),
      ),
    ).toBeNull();
  });

  it("deletes only a provably stale owner prefix", async () => {
    const commonDir = await mkdtemp(join(tmpdir(), "omp-owner-test-"));
    const repository: GitRepository = {
      commonDir,
      gitDir: commonDir,
      worktree: commonDir,
      storeDir: commonDir,
    };
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    await mkdir(ownersDir, { recursive: true });
    await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, 9999));
    await writeFile(join(ownersDir, `${ownerB}.json`), lease(ownerB, hostA, process.pid));
    const refs = new Set([`refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`]);
    const git: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") {
        return {
          stdout: [...refs].map((ref) => `${ref}\0${objectHash}`).join("\n"),
          stderr: "",
          code: 0,
        };
      }
      for (const ref of refs) refs.delete(ref);
      return { stdout: "", stderr: "", code: 0 };
    };
    const registry = new CheckpointOwnerRegistry({
      ownerId: ownerB,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
      probePid: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
      shutdownWaitMs: 1_000,
    });
    expect(await registry.ensureInitialized(repository, git)).toBe("v2");
    await registry.shutdown();
    expect(refs.size).toBe(0);
    await expect(readFile(join(ownersDir, `${ownerA}.json`), "utf8")).rejects.toThrow();
    await expect(readFile(join(ownersDir, `${ownerB}.json`), "utf8")).rejects.toThrow();
    expect(await readdir(ownersDir)).not.toContain(`${ownerB}.json`);
  });

  it("expires a remote owner only after its lease goes untouched for the TTL", async () => {
    const commonDir = await mkdtemp(join(tmpdir(), "omp-owner-remote-"));
    const repository: GitRepository = {
      commonDir,
      gitDir: commonDir,
      worktree: commonDir,
      storeDir: commonDir,
    };
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const oldHost = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    await mkdir(ownersDir, { recursive: true });
    await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, oldHost, 9999));
    await writeFile(join(ownersDir, `${ownerB}.json`), lease(ownerB, oldHost, 9999));
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000);
    await utimes(join(ownersDir, `${ownerA}.json`), eightDaysAgo, eightDaysAgo);
    const refs = new Set([`refs/omp-undo-redo/v2/${ownerA}/${compactId}/before`]);
    const git: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") {
        const prefix = args[args.length - 1];
        return {
          stdout: [...refs]
            .filter((ref) => ref.startsWith(prefix))
            .map((ref) => `${ref}\0${objectHash}`)
            .join("\n"),
          stderr: "",
          code: 0,
        };
      }
      refs.clear();
      return { stdout: "", stderr: "", code: 0 };
    };
    const registry = new CheckpointOwnerRegistry({
      ownerId: "44444444-4444-4444-8444-444444444444",
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
      probePid: () => {
        throw new Error("a remote owner must not be probed");
      },
      shutdownWaitMs: 1_000,
    });
    try {
      expect(await registry.ensureInitialized(repository, git)).toBe("v2");
      await registry.shutdown();
      expect(refs.size).toBe(0);
      await expect(readFile(join(ownersDir, `${ownerA}.json`), "utf8")).rejects.toThrow();
      expect(await readFile(join(ownersDir, `${ownerB}.json`), "utf8")).toContain(ownerB);
    } finally {
      await rm(commonDir, { recursive: true, force: true });
    }
  });

  it("keeps a live owner's lease fresh until shutdown and restores an expired one", async () => {
    const commonDir = await mkdtemp(join(tmpdir(), "omp-owner-heartbeat-"));
    const repository: GitRepository = {
      commonDir,
      gitDir: commonDir,
      worktree: commonDir,
      storeDir: commonDir,
    };
    const leaseFile = join(commonDir, "omp-undo-redo", "owners", `${ownerA}.json`);
    const git: GitRunner = async () => ({ stdout: "", stderr: "", code: 0 });
    const hour = 60 * 60 * 1_000;
    const longAgo = new Date(Date.now() - 10 * 24 * hour);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const registry = new CheckpointOwnerRegistry({
      ownerId: ownerA,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
    });
    try {
      expect(await registry.ensureInitialized(repository, git)).toBe("v2");
      await utimes(leaseFile, longAgo, longAgo);
      await vi.advanceTimersByTimeAsync(hour);
      await vi.waitFor(async () =>
        expect(Date.now() - (await stat(leaseFile)).mtimeMs).toBeLessThan(hour),
      );

      await rm(leaseFile);
      await vi.advanceTimersByTimeAsync(hour);
      await vi.waitFor(async () => expect(await readFile(leaseFile, "utf8")).toContain(ownerA));

      await registry.shutdown();
      await rm(leaseFile, { force: true });
      await vi.advanceTimersByTimeAsync(2 * hour);
      await expect(stat(leaseFile)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
      await registry.shutdown();
      await rm(commonDir, { recursive: true, force: true });
    }
  });

  it("preserves a live foreign owner with real Git", async () => {
    const { cwd, commonDir, git, repository } = await makeRepository();
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const liveRef = `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`;
    try {
      await mkdir(ownersDir, { recursive: true });
      await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, process.pid));
      expect((await git(["update-ref", liveRef, "HEAD"])).code).toBe(0);
      const registry = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
        shutdownWaitMs: 1_000,
      });

      expect(await registry.ensureInitialized(repository, git)).toBe("v2");
      await registry.shutdown();

      expect((await git(["show-ref", "--verify", liveRef])).code).toBe(0);
      expect(await readFile(join(ownersDir, `${ownerA}.json`), "utf8")).toContain(ownerA);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("preserves changed refs and their stale-owner lease", async () => {
    const commonDir = await mkdtemp(join(tmpdir(), "omp-owner-mismatch-"));
    const repository: GitRepository = {
      commonDir,
      gitDir: commonDir,
      worktree: commonDir,
      storeDir: commonDir,
    };
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const changedRef = `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`;
    await mkdir(ownersDir, { recursive: true });
    await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, 9999));
    const git: GitRunner = async (args) =>
      args[0] === "for-each-ref"
        ? { stdout: `${changedRef}\0${objectHash}\n`, stderr: "", code: 0 }
        : { stdout: "", stderr: "compare failed", code: 1 };
    const registry = new CheckpointOwnerRegistry({
      ownerId: ownerB,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
      probePid: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
      shutdownWaitMs: 1_000,
    });

    expect(await registry.ensureInitialized(repository, git)).toBe("v2");
    await registry.shutdown();

    expect(await readFile(join(ownersDir, `${ownerA}.json`), "utf8")).toContain(ownerA);
    await rm(commonDir, { recursive: true, force: true });
  });

  it("does not split or retry a timed-out stale deletion", async () => {
    const commonDir = await mkdtemp(join(tmpdir(), "omp-owner-timeout-"));
    const repository: GitRepository = {
      commonDir,
      gitDir: commonDir,
      worktree: commonDir,
      storeDir: commonDir,
    };
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const refs = [
      `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`,
      `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/after`,
    ];
    await mkdir(ownersDir, { recursive: true });
    await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, 9999));
    let updateCalls = 0;
    const git: GitRunner = async (args) => {
      if (args[0] === "for-each-ref") {
        return {
          stdout: refs.map((ref) => `${ref}\0${objectHash}`).join("\n"),
          stderr: "",
          code: 0,
        };
      }
      updateCalls++;
      return { stdout: "", stderr: "timed out", code: 1, error: "timeout" };
    };
    const registry = new CheckpointOwnerRegistry({
      ownerId: ownerB,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
      probePid: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
      shutdownWaitMs: 1_000,
    });

    expect(await registry.ensureInitialized(repository, git)).toBe("v2");
    await registry.shutdown();

    expect(updateCalls).toBe(1);
    expect(await readFile(join(ownersDir, `${ownerA}.json`), "utf8")).toContain(ownerA);
    await rm(commonDir, { recursive: true, force: true });
  });

  it("leaves no ref lock behind when another git holds packed-refs.lock", async () => {
    // The deletion's timeout equalled git's own 1 s wait for packed-refs.lock,
    // so git was killed holding `<ref>.lock`, which blocked that ref for good.
    const { cwd, commonDir, git, repository } = await makeRepository();
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const ref = `refs/omp-undo-redo/v2/${ownerA}/${compactId}/before`;
    const packedLock = join(commonDir, "packed-refs.lock");
    try {
      await mkdir(ownersDir, { recursive: true });
      await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, 9999));
      expect((await git(["update-ref", ref, "HEAD"])).code).toBe(0);
      await writeFile(packedLock, "");
      const registry = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
        probePid: () => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
        shutdownWaitMs: 15_000,
      });
      expect(await registry.ensureInitialized(repository, git)).toBe("v2");
      await registry.shutdown();
      await expect(stat(join(commonDir, `${ref}.lock`))).rejects.toMatchObject({ code: "ENOENT" });
      // Kept for the next launch, which can now delete it.
      expect((await git(["show-ref", "--verify", ref])).code).toBe(0);
      expect(await readFile(join(ownersDir, `${ownerA}.json`), "utf8")).toContain(ownerA);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30000);

  it("reaps only v2 owner refs and preserves legacy and future versions", async () => {
    const { cwd, commonDir, git, repository } = await makeRepository();
    const ownersDir = join(commonDir, "omp-undo-redo", "owners");
    const staleV2 = `refs/omp-undo-redo/v2/${ownerA}/${compactId}/before`;
    const staleOldV2 = `refs/omp-undo-redo/v2/${ownerA}/${sessionHash}/${checkpointId}/before`;
    const legacy = `refs/omp-undo-redo/${sessionHash}/${checkpointId}/before`;
    const future = `refs/omp-undo-redo/v3/${ownerA}/${sessionHash}/${checkpointId}/before`;
    try {
      await mkdir(ownersDir, { recursive: true });
      await writeFile(join(ownersDir, `${ownerA}.json`), lease(ownerA, hostA, 9999));
      for (const ref of [staleV2, staleOldV2, legacy, future]) {
        expect((await git(["update-ref", ref, "HEAD"])).code).toBe(0);
      }
      const registry = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
        probePid: () => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
        shutdownWaitMs: 1_000,
      });

      expect(await registry.ensureInitialized(repository, git)).toBe("v2");
      await registry.shutdown();

      expect((await git(["show-ref", "--verify", staleV2])).code).not.toBe(0);
      expect((await git(["show-ref", "--verify", staleOldV2])).code).not.toBe(0);
      expect((await git(["show-ref", "--verify", legacy])).code).toBe(0);
      expect((await git(["show-ref", "--verify", future])).code).toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  it("falls back to legacy refs when lease publication fails", async () => {
    const { cwd } = await makeRepository();
    try {
      const snap = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
      const { storeDir } = await gitRepository(cwd);
      await writeFile(join(storeDir, "omp-undo-redo"), "block owner directory");
      const registry = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
      });

      const prepared = await prepareBeforeTurn(snap, "legacy-fallback", defaultPool, registry);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      expect(prepared.checkpoint.beforeRef).not.toContain("/v2/");
      expect(await releasePendingCheckpoint(snap, prepared.checkpoint, defaultPool)).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps a live owner's checkpoints usable for undo and redo during another scan", async () => {
    const { cwd } = await makeRepository();
    const git = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
    const ownerRegistry = new CheckpointOwnerRegistry({
      ownerId: ownerA,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
    });
    try {
      const prepared = await prepareBeforeTurn(git, "live-navigation", defaultPool, ownerRegistry);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const finished = await finishAfterTurn(
        git,
        prepared.checkpoint,
        "parent",
        "leaf",
        defaultPool,
      );
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;

      const scanner = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
        shutdownWaitMs: 1_000,
      });
      expect(await scanner.ensureInitialized(prepared.checkpoint.repository, git)).toBe("v2");
      await scanner.shutdown();

      let leaf = "leaf";
      const port: NavigationPort = {
        getLeafId: () => leaf,
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async (targetId) => {
          leaf = targetId;
          return { cancelled: false };
        },
      };
      const navigation = new SessionNavigation(port, () => git);
      await navigation.recordTurnEnd(finished.checkpoint);

      const restored = { status: "moved", files: "restored", restoredFiles: ["tracked.txt"] };
      expect(await navigation.undo()).toEqual(restored);
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("before\n");
      expect(await navigation.redo()).toEqual(restored);
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("after\n");
      await navigation.suspend();
    } finally {
      await ownerRegistry.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("turns a live owner's checkpoint reaped by a remote TTL into a hole for undo and redo", async () => {
    const { cwd } = await makeRepository();
    const git = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
    const ownerRegistry = new CheckpointOwnerRegistry({
      ownerId: ownerA,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
    });
    try {
      const prepared = await prepareBeforeTurn(
        git,
        "reaped-navigation",
        defaultPool,
        ownerRegistry,
      );
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const finished = await finishAfterTurn(
        git,
        prepared.checkpoint,
        "parent",
        "leaf",
        defaultPool,
      );
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { repository } = prepared.checkpoint;

      // Another host whose clock runs 8 days ahead reaps the live owner.
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000);
      const leaseFile = join(repository.storeDir, "omp-undo-redo", "owners", `${ownerA}.json`);
      await utimes(leaseFile, eightDaysAgo, eightDaysAgo);
      const scanner = new CheckpointOwnerRegistry({
        ownerId: ownerB,
        hostIdentity: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", persistent: true },
        hostname: "other-host",
        runtimeScope,
        shutdownWaitMs: 1_000,
      });
      expect(await scanner.ensureInitialized(repository, git)).toBe("v2");
      await scanner.shutdown();
      const store = { env: storeEnv(repository) };
      expect(
        (await git(["show-ref", "--verify", finished.checkpoint.afterRef], store)).code,
      ).not.toBe(0);

      let leaf = "leaf";
      const port: NavigationPort = {
        getLeafId: () => leaf,
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async (targetId) => {
          leaf = targetId;
          return { cancelled: false };
        },
      };
      const navigation = new SessionNavigation(port, () => git);
      await navigation.recordTurnEnd(finished.checkpoint);

      const hole = { status: "moved", files: "unavailable", reason: "checkpoint_removed" };
      expect(await navigation.undo()).toEqual(hole);
      expect(leaf).toBe("parent");
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("after\n");
      expect(await navigation.redo()).toEqual(hole);
      expect(leaf).toBe("leaf");
      expect(navigation.snapshot().checkpoints).toEqual([
        { kind: "session", reason: "checkpoint_removed", parentLeafId: "parent", leafId: "leaf" },
      ]);
    } finally {
      await ownerRegistry.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("turns a half-reaped checkpoint into a hole at redo and releases its surviving ref", async () => {
    const { cwd } = await makeRepository();
    const git = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
    const ownerRegistry = new CheckpointOwnerRegistry({
      ownerId: ownerA,
      hostIdentity: { id: hostA, persistent: true },
      hostname: "test-host",
      runtimeScope,
    });
    try {
      const prepared = await prepareBeforeTurn(git, "half-reaped", defaultPool, ownerRegistry);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const finished = await finishAfterTurn(
        git,
        prepared.checkpoint,
        "parent",
        "leaf",
        defaultPool,
      );
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { beforeRef, beforeHash, afterRef, repository } = finished.checkpoint;
      const store = { env: storeEnv(repository) };

      let leaf = "leaf";
      const port: NavigationPort = {
        getLeafId: () => leaf,
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async (targetId) => {
          leaf = targetId;
          return { cancelled: false };
        },
      };
      const navigation = new SessionNavigation(port, () => git);
      await navigation.recordTurnEnd(finished.checkpoint);
      expect((await navigation.undo()).status).toBe("moved");
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("before\n");

      // A reap that took only the before ref (the turn was still running).
      expect((await git(["update-ref", "-d", beforeRef, beforeHash], store)).code).toBe(0);
      expect(await navigation.redo()).toEqual({
        status: "moved",
        files: "unavailable",
        reason: "checkpoint_removed",
      });
      expect(leaf).toBe("leaf");
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("before\n");
      expect((await git(["show-ref", "--verify", afterRef], store)).code).not.toBe(0);
    } finally {
      await ownerRegistry.shutdown();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // Snapshot refs live in the store, which sets `core.longpaths`; a long
  // repository path must still capture, retain, and restore.
  it.skipIf(process.platform !== "win32")(
    "captures, retains, and restores at a 130-character Windows repository path",
    async (context) => {
      const root = await mkdtemp(join(tmpdir(), "omp-long-"));
      const padding = 130 - "\\omp-owner-repo-XXXXXX".length - root.length - 1;
      if (padding < 1) {
        await rm(root, { recursive: true, force: true });
        return context.skip();
      }
      const parent = join(root, "p".repeat(padding));
      await mkdir(parent);
      const { cwd } = await makeRepository(parent);
      expect(cwd.length).toBe(130);
      const git = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
      const ownerRegistry = new CheckpointOwnerRegistry({
        ownerId: ownerA,
        hostIdentity: { id: hostA, persistent: true },
        hostname: "test-host",
        runtimeScope,
      });
      try {
        const prepared = await prepareBeforeTurn(git, "long-path", defaultPool, ownerRegistry);
        expect(prepared).toMatchObject({ status: "git" });
        if (prepared.status !== "git") return;
        expect(prepared.checkpoint.beforeRef).toContain("/v2/");
        await writeFile(join(cwd, "tracked.txt"), "after\n");
        const finished = await finishAfterTurn(
          git,
          prepared.checkpoint,
          "parent",
          "leaf",
          defaultPool,
        );
        expect(finished).toMatchObject({ status: "git" });
        if (finished.status !== "git") return;
        const retained = await retainCheckpointForResume(git, "long-path", finished.checkpoint);
        expect(retained.beforeRef.startsWith(HISTORY_REF_ROOT)).toBe(true);

        expect(await privateRefs(cwd)).toEqual(
          expect.arrayContaining([retained.beforeRef, retained.afterRef]),
        );

        let leaf = "leaf";
        const port: NavigationPort = {
          getLeafId: () => leaf,
          getBranch: () => [],
          getEntry: () => undefined,
          navigateTree: async (targetId) => {
            leaf = targetId;
            return { cancelled: false };
          },
        };
        const navigation = new SessionNavigation(port, () => git);
        await navigation.recordTurnEnd(retained);
        expect(await navigation.undo()).toEqual({
          status: "moved",
          files: "restored",
          restoredFiles: ["tracked.txt"],
        });
        expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("before\n");
      } finally {
        await ownerRegistry.shutdown();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("owner liveness", () => {
  it("preserves current, remote, and uncertain owners", () => {
    const current = parseCheckpointOwnerLease(`${ownerA}.json`, lease(ownerA));
    const remote = parseCheckpointOwnerLease(
      `${ownerB}.json`,
      lease(ownerB, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
    );
    const otherScope = parseCheckpointOwnerLease(
      `${ownerB}.json`,
      JSON.stringify({ ...JSON.parse(lease(ownerB)), runtimeScope: "d".repeat(64) }),
    );
    expect(
      current &&
        classifyCheckpointOwner(current, {
          currentOwnerId: ownerA,
          currentHostId: hostA,
          currentHostname: "test-host",
          currentRuntimeScope: runtimeScope,
        }),
    ).toBe("alive");
    expect(
      remote &&
        classifyCheckpointOwner(remote, {
          currentOwnerId: ownerA,
          currentHostId: hostA,
          currentHostname: "test-host",
          currentRuntimeScope: runtimeScope,
        }),
    ).toBe("remote");
    expect(
      otherScope &&
        classifyCheckpointOwner(otherScope, {
          currentOwnerId: ownerA,
          currentHostId: hostA,
          currentHostname: "test-host",
          currentRuntimeScope: runtimeScope,
          probePid: () => {
            throw new Error("a foreign runtime scope must not be probed");
          },
        }),
    ).toBe("remote");
    expect(
      remote &&
        classifyCheckpointOwner(remote, {
          currentOwnerId: ownerA,
          currentHostId: hostA,
          currentHostname: "test-host",
          currentRuntimeScope: null,
        }),
    ).toBe("unknown");
  });

  it("reuses a persistent host ID and does not overwrite malformed state", async () => {
    const home = await mkdtemp(join(tmpdir(), "omp-host-test-"));
    // Empty env: test/setup.ts points XDG_STATE_HOME at a shared scratch dir.
    const resolveId = (id: string) =>
      resolvePersistentHostId({
        platform: "linux",
        env: {},
        homeDirectory: home,
        randomId: () => id,
      });
    const path = join(home, ".local", "state", "omp-undo-redo", "host-id");
    try {
      const first = await resolveId(hostA);
      expect(first).toEqual({ id: hostA, persistent: true });
      expect(await resolveId(ownerA)).toEqual(first);

      // Replaced, the machine would lose the identity its stores and leases name.
      const malformed = `${hostA} edited by hand\n`;
      await writeFile(path, malformed);
      expect(await resolveId(ownerA)).toEqual({ id: null, persistent: false });
      expect(await readFile(path, "utf8")).toBe(malformed);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("binds Linux cleanup to both boot and PID namespace identity", async () => {
    const first = await resolveRuntimeScope({
      platform: "linux",
      readFile: async () => "11111111-1111-4111-8111-111111111111\n",
      readlink: async () => "pid:[4026531836]",
    });
    const otherNamespace = await resolveRuntimeScope({
      platform: "linux",
      readFile: async () => "11111111-1111-4111-8111-111111111111\n",
      readlink: async () => "pid:[4026532999]",
    });
    const unavailable = await resolveRuntimeScope({
      platform: "linux",
      readFile: async () => {
        throw new Error("unavailable");
      },
      readlink: async () => "pid:[4026531836]",
    });

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(otherNamespace).not.toBe(first);
    expect(unavailable).toBeNull();
  });

  it("binds Windows and macOS cleanup to the OS boot ID", async () => {
    const windowsBoot = (id: string) => async () =>
      `\r\nHKEY_LOCAL_MACHINE\\...\\PrefetchParameters\r\n    BootId    REG_DWORD    ${id}\r\n\r\n`;
    const macBoot = (id: string) => async () => `${id}\n`;
    const failing = async (): Promise<string> => {
      throw new Error("blocked");
    };
    const scope = (platform: NodeJS.Platform, runCommand: () => Promise<string>) =>
      resolveRuntimeScope({ platform, env: {}, runCommand });

    const windows = await scope("win32", windowsBoot("0x1d"));
    expect(windows).toMatch(/^[0-9a-f]{64}$/);
    expect(await scope("win32", windowsBoot("0x1d"))).toBe(windows);
    expect(await scope("win32", windowsBoot("0x1e"))).not.toBe(windows);

    const mac = await scope("darwin", macBoot("6F2D3C1A-0B4E-4C8D-9A7F-1E2D3C4B5A69"));
    expect(await scope("darwin", macBoot("6f2d3c1a-0b4e-4c8d-9a7f-1e2d3c4b5a69"))).toBe(mac);
    expect(await scope("darwin", macBoot("7F2D3C1A-0B4E-4C8D-9A7F-1E2D3C4B5A69"))).not.toBe(mac);

    // An unreadable or unparsable boot ID keeps one boot-less scope per platform,
    // never null: cleanup still works, as before boot IDs were read.
    const windowsFallback = await scope("win32", failing);
    expect(windowsFallback).toMatch(/^[0-9a-f]{64}$/);
    expect(await scope("win32", async () => "ERROR: access denied")).toBe(windowsFallback);
    expect(windowsFallback).not.toBe(windows);
    expect(await scope("darwin", macBoot("garbage"))).toBe(await scope("darwin", failing));
  });
});
