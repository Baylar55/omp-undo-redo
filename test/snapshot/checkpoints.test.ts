import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";
import {
  appendFile,
  mkdir,
  chmod,
  copyFile,
  link,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep, toNamespacedPath } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { SessionNavigation } from "../../src/session/navigation.js";
import { finishAfterTurn, prepareBeforeTurn } from "../../src/snapshot/capture.js";
import type {
  GitCheckpoint,
  GitRunner,
  GitRunOptions,
  NavigationPort,
  PendingGitCheckpoint,
  SessionEntryLike,
  SessionReader,
  TurnCheckpoint,
} from "../../src/types.js";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { defaultPool, gitRepository, privateRefs, snapshotEnv } from "../helpers/index.js";
import { checkpointNamespace } from "../../src/infra/paths.js";
import { storeEnv } from "../../src/store/git-store.js";
import { HISTORY_REF_ROOT, releaseRefs } from "../../src/store/refs.js";
import { resolveRepository } from "../../src/store/discovery.js";
import {
  releaseCheckpoint,
  releasePendingCheckpoint,
  retainCheckpointForResume,
} from "../../src/snapshot/checkpoint-refs.js";
import {
  applyCheckPaths,
  pathsBeyondLinks,
  nestedRepositoryPins,
  pathsOutsideSnapshots,
} from "../../src/snapshot/restore-scope.js";
import { applyCheckpoint } from "../../src/snapshot/restore.js";
import { historyDirectory } from "../../src/history/layout.js";

const execFileAsync = promisify(execFile);
const releasePersistentSnapshotIndices =
  defaultPool.releasePersistentSnapshotIndices.bind(defaultPool);

function reader(entries: SessionEntryLike[], leafId: string | null): SessionReader {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    getLeafId: () => leafId,
    getEntry: (id) => byId.get(id),
    getBranch: (fromId) => {
      const result: SessionEntryLike[] = [];
      let current = fromId ? byId.get(fromId) : undefined;
      while (current) {
        result.unshift(current);
        current = current.parentId ? byId.get(current.parentId) : undefined;
      }
      return result;
    },
  };
}

function gitRunner(cwd: string, env?: Record<string, string>): GitRunner {
  const runner: GitRunner = async (args, options) => {
    const mergedEnv =
      env || options?.env ? { ...process.env, ...env, ...options?.env } : process.env;
    if (options?.stdin !== undefined) {
      const child = spawn("git", args, {
        cwd,
        env: mergedEnv,
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.stdin.on("error", () => {});
      child.stdin.end(options.stdin);
      try {
        const [code] = (await once(child, "close")) as [number | null];
        return { stdout, stderr, code: typeof code === "number" ? code : 1 };
      } catch (error) {
        return { stdout, stderr: `${stderr}${String(error)}`, code: 1 };
      }
    }
    try {
      const result = await execFileAsync("git", args, {
        cwd,
        env: mergedEnv,
        windowsHide: true,
      });
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? "",
        code: typeof failure.code === "number" ? failure.code : 1,
      };
    }
  };
  runner.cwd = cwd;
  if (env) runner.env = env;
  return runner;
}

async function makeRepo(): Promise<{ cwd: string; git: GitRunner; snap: GitRunner }> {
  const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-repo-"));
  const git = gitRunner(cwd);
  await git(["init", "-q"]);
  await git(["config", "user.name", "test"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "core.autocrlf", "false"]);
  const snap = gitRunner(cwd, await snapshotEnv(cwd));
  return { cwd, git, snap };
}

async function initializeBranch(git: GitRunner, cwd: string): Promise<void> {
  await writeFile(join(cwd, "tracked.txt"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-qm", "base"]);
  await git(["branch", "-M", "A"]);
}

async function text(
  git: GitRunner,
  args: string[],
  options?: Parameters<GitRunner>[1],
): Promise<string> {
  const result = await git(args, options);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function branchRefs(git: GitRunner): Promise<string> {
  return text(git, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"]);
}

async function indexPath(git: GitRunner, cwd: string): Promise<string> {
  const value = await text(git, ["rev-parse", "--git-path", "index"]);
  return isAbsolute(value) ? value : resolve(cwd, value);
}

async function indexState(
  git: GitRunner,
  cwd: string,
): Promise<{
  tree: string;
  raw: Buffer;
}> {
  const path = await indexPath(git, cwd);
  return { tree: await text(git, ["write-tree"]), raw: await readFile(path) };
}

function pendingCheckpoint(
  result: Awaited<ReturnType<typeof prepareBeforeTurn>>,
): PendingGitCheckpoint {
  expect(result.status).toBe("git");
  if (result.status !== "git") throw new Error(`Expected Git checkpoint, got ${result.reason}`);
  return result.checkpoint;
}

function completedCheckpoint(result: Awaited<ReturnType<typeof finishAfterTurn>>): GitCheckpoint {
  expect(result.status).toBe("git");
  if (result.status !== "git") throw new Error(`Expected Git checkpoint, got ${result.reason}`);
  return result.checkpoint;
}

/** Makes `path` unreadable for git until the returned release runs: an
 *  exclusive share-mode handle on Windows (how a running app holds its
 *  database), mode 000 elsewhere. */
async function lockFile(path: string): Promise<() => Promise<void>> {
  if (process.platform !== "win32") {
    await chmod(path, 0o000);
    return () => chmod(path, 0o644);
  }
  const holder = spawn(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$h = [IO.File]::Open($env:LOCK_PATH, 'Open', 'ReadWrite', 'None'); 'locked'; [Console]::In.ReadLine() | Out-Null",
    ],
    { env: { ...process.env, LOCK_PATH: path }, windowsHide: true },
  );
  const [chunk] = (await once(holder.stdout, "data")) as [Buffer];
  if (!chunk.toString().includes("locked")) throw new Error(`lock failed: ${chunk.toString()}`);
  return async () => {
    const closed = once(holder, "close");
    holder.stdin.end("\n");
    await closed;
  };
}

describe("checkpoint namespaces", () => {
  it("hashes session IDs and keeps refs in the private namespace", () => {
    const namespace = checkpointNamespace("session/raw id");
    expect(namespace).toMatch(/^[0-9a-f]{64}$/);
    expect(namespace).not.toContain("session");
  });
});

describe("repository resolution", () => {
  it("resolves gitDir and commonDir identically from a subdirectory", async () => {
    const { cwd, git } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const nested = join(cwd, "pkg", "deep");
      await mkdir(nested, { recursive: true });

      const fromRoot = await resolveRepository(gitRunner(cwd));
      const fromNested = await resolveRepository(gitRunner(nested));
      expect("repository" in fromRoot).toBe(true);
      expect("repository" in fromNested).toBe(true);
      if (!("repository" in fromRoot) || !("repository" in fromNested)) return;

      // git prints --git-dir/--git-common-dir relative to cwd; resolving them
      // against the worktree root escaped the repository from a subdirectory.
      expect(fromNested.repository).toEqual(fromRoot.repository);
      expect(fromNested.repository.commonDir.startsWith(fromRoot.repository.worktree)).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps trailing spaces in worktree and git-dir names instead of resolving to siblings",
    async () => {
      const base = await realpath(await mkdtemp(join(tmpdir(), "omp-undo-redo-space-")));
      try {
        // The git dir lives outside the worktree, so --git-dir/--git-common-dir
        // print its own name, trailing space included.
        for (const suffix of ["", " "]) {
          await mkdir(join(base, `proj${suffix}`, "sub"), { recursive: true });
          const init = ["init", "-q", "--separate-git-dir", join(base, `store${suffix}`)];
          expect((await gitRunner(join(base, `proj${suffix}`))(init)).code).toBe(0);
        }
        const resolved = await resolveRepository(gitRunner(join(base, "proj ", "sub")));
        expect("repository" in resolved && resolved.repository).toEqual({
          worktree: join(base, "proj "),
          gitDir: join(base, "store "),
          commonDir: join(base, "store "),
        });
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  );
});

describe("history-safe Git checkpoints", () => {
  it("keeps an intervening agent commit and preserves refs, index, undo, and redo", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const beforeIndex = await indexState(git, cwd);
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, "intervening-commit", defaultPool),
      );
      expect(before).not.toBeNull();
      if (!before) return;
      expect(await indexState(git, cwd)).toEqual(beforeIndex);

      await writeFile(join(cwd, "agent.txt"), "agent commit\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "agent change"]);
      const agentCommit = await text(git, ["rev-parse", "HEAD"]);
      const branchTip = await text(git, ["rev-parse", "refs/heads/A"]);
      const afterAgentIndex = await indexState(git, cwd);
      await writeFile(join(cwd, "turn.txt"), "uncommitted turn change\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;

      expect(await text(git, ["rev-parse", "HEAD"])).toBe(agentCommit);
      expect(await text(git, ["rev-parse", "refs/heads/A"])).toBe(branchTip);
      expect(await text(git, ["log", "--first-parent", "--format=%H"])).toContain(agentCommit);
      expect(await indexState(git, cwd)).toEqual(afterAgentIndex);
      const storeRunner = gitRunner(cwd, storeEnv(after.repository));
      expect(await text(storeRunner, ["rev-parse", `${after.beforeRef}^{commit}`])).toBe(
        after.beforeHash,
      );
      expect(await text(storeRunner, ["rev-parse", `${after.afterRef}^{commit}`])).toBe(
        after.afterHash,
      );

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["agent.txt", "turn.txt"],
      });
      expect(await text(git, ["rev-parse", "HEAD"])).toBe(agentCommit);
      await expect(readFile(join(cwd, "agent.txt"))).rejects.toThrow();
      await expect(readFile(join(cwd, "turn.txt"))).rejects.toThrow();
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["agent.txt", "turn.txt"],
      });
      expect(await text(git, ["rev-parse", "HEAD"])).toBe(agentCommit);
      expect(await readFile(join(cwd, "agent.txt"), "utf8")).toBe("agent commit\n");
      expect(await readFile(join(cwd, "turn.txt"), "utf8")).toBe("uncommitted turn change\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("snapshots a repository whose core.safecrlf would refuse the conversion", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await git(["config", "core.autocrlf", "true"]);
      await git(["config", "core.safecrlf", "true"]);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "safecrlf-turn", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;

      // An LF file under autocrlf=true: `git add` with safecrlf=true aborts on it.
      await writeFile(join(cwd, "turn.txt"), "line one\nline two\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;
      expect(await text(snap, ["ls-tree", "-r", "--name-only", after.afterHash])).toContain(
        "turn.txt",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // `eol`: what `core.autocrlf` writes for a text attribute (true: CRLF,
  // input: LF) on every platform, where `core.eol` alone would write native.
  it.each([
    ["true", "\r\n"],
    ["input", "\n"],
  ])("restores worktree bytes exactly under core.autocrlf=%s", async (setting, eol) => {
    const { cwd, git, snap } = await makeRepo();
    const bytes = (name: string) => readFile(join(cwd, name), "latin1");
    const auto = (first: string) => `${first}${eol}w2${eol}`;
    try {
      await initializeBranch(git, cwd);
      await git(["config", "core.autocrlf", setting]);
      // crlf.txt is committed under autocrlf: the repository's index holds its
      // LF blob with stat data that matches the CRLF file on disk (backdated,
      // so git's racy check does not re-hash it anyway). w.auto has a text
      // attribute, which still normalizes it, and is written back with the
      // line ending `core.autocrlf` gives it.
      await writeFile(join(cwd, ".gitattributes"), "*.auto text=auto\n");
      await writeFile(join(cwd, "crlf.txt"), "c1\r\nc2\r\n");
      const old = new Date(Date.now() - 60_000);
      await utimes(join(cwd, "crlf.txt"), old, old);
      await writeFile(join(cwd, "w.auto"), auto("w1"));
      await git(["add", "."]);
      await git(["commit", "-qm", "eol"]);
      await writeFile(join(cwd, "lf.txt"), "line1\nline2\n");
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, `exact-bytes-${setting}`, defaultPool),
      );
      await writeFile(join(cwd, "lf.txt"), "line1\nchanged\n");
      await writeFile(join(cwd, "crlf.txt"), "c1\r\nchanged\r\n");
      await writeFile(join(cwd, "w.auto"), auto("changed"));
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes("lf.txt")).toBe("line1\nline2\n");
      expect(await bytes("crlf.txt")).toBe("c1\r\nc2\r\n");
      expect(await bytes("w.auto")).toBe(auto("w1"));
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes("lf.txt")).toBe("line1\nchanged\n");
      expect(await bytes("crlf.txt")).toBe("c1\r\nchanged\r\n");
      expect(await bytes("w.auto")).toBe(auto("changed"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("records and reverts a turn that only changes line endings", async () => {
    const { cwd, git, snap } = await makeRepo();
    const bytes = () => readFile(join(cwd, "eol.txt"), "latin1");
    try {
      await initializeBranch(git, cwd);
      await git(["config", "core.autocrlf", "true"]);
      await writeFile(join(cwd, "eol.txt"), "e1\r\ne2\r\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "eol-only", defaultPool));
      await writeFile(join(cwd, "eol.txt"), "e1\ne2\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      const tree = (hash: string) => text(snap, ["rev-parse", `${hash}^{tree}`]);
      expect(await tree(after.afterHash)).not.toBe(await tree(after.beforeHash));

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes()).toBe("e1\r\ne2\r\n");
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes()).toBe("e1\ne2\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("writes restored files under the attributes of the snapshot a .gitattributes change restores", async () => {
    const { cwd, git, snap } = await makeRepo();
    const bytes = (name: string) => readFile(join(cwd, name), "latin1");
    const lines = (eol: string, first: string, last: string) =>
      [first, "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9", last].map((l) => l + eol).join("");
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "a.txt"), "one\ntwo\n");
      await writeFile(join(cwd, "d.txt"), lines("\n", "l1", "l10"));
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "attributes", defaultPool));
      await writeFile(join(cwd, ".gitattributes"), "*.txt text eol=crlf\n");
      await writeFile(join(cwd, "a.txt"), "one\r\ntwo\r\nthree\r\n");
      await writeFile(join(cwd, "d.txt"), lines("\r\n", "L1", "l10"));
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      // git apply converted under the turn's attributes (CRLF), and redo then
      // read the untouched files as drift.
      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
        restoredFiles: [".gitattributes", "a.txt", "d.txt"],
      });
      expect(await bytes("a.txt")).toBe("one\ntwo\n");
      expect(await bytes("d.txt")).toBe(lines("\n", "l1", "l10"));
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes(".gitattributes")).toBe("*.txt text eol=crlf\n");
      expect(await bytes("a.txt")).toBe("one\r\ntwo\r\nthree\r\n");
      expect(await bytes("d.txt")).toBe(lines("\r\n", "L1", "l10"));

      // A file the user edited outside the hunks is merged by apply, never
      // replaced by the snapshot's blob.
      await writeFile(join(cwd, "d.txt"), lines("\r\n", "L1", "user"));
      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await bytes("a.txt")).toBe("one\ntwo\n");
      expect((await bytes("d.txt")).replaceAll("\r\n", "\n")).toBe(lines("\n", "l1", "user"));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores a checkpoint captured with line-ending conversion through that conversion", async () => {
    const { cwd, git, snap } = await makeRepo();
    const index = join(cwd, ".git", "legacy-index");
    // How earlier versions snapshotted: `add -A` with the repository's
    // conversion, and no exact-bytes line in the commit message.
    const legacySnapshot = async () => {
      const env = { GIT_INDEX_FILE: index };
      await text(snap, ["read-tree", "HEAD"], { env });
      await text(snap, ["add", "-A"], { env });
      const tree = await text(snap, ["write-tree"], { env });
      return text(snap, ["commit-tree", tree, "-m", "omp-undo-redo: before turn"]);
    };
    try {
      await initializeBranch(git, cwd);
      await git(["config", "core.autocrlf", "true"]);
      await writeFile(join(cwd, "old.txt"), "o1\r\no2\r\n");
      const beforeHash = await legacySnapshot();
      await writeFile(join(cwd, "old.txt"), "o1\r\nchanged\r\n");
      const afterHash = await legacySnapshot();

      expect(await applyCheckpoint(snap, afterHash, beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await readFile(join(cwd, "old.txt"), "latin1")).toBe("o1\r\no2\r\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("preserves staged turn state while undoing and redoing the worktree", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, "staged-turn-divergence", defaultPool),
      );
      expect(before).not.toBeNull();
      if (!before) return;

      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await git(["add", "tracked.txt"]);
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;

      const savedIndexPath = await indexPath(git, cwd);
      const savedIndex = await indexState(git, cwd);
      expect(await text(git, ["status", "--short"], { env: { GIT_OPTIONAL_LOCKS: "0" } })).toBe(
        "M  tracked.txt",
      );

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("base\n");
      expect(await readFile(savedIndexPath)).toEqual(savedIndex.raw);
      expect(await text(git, ["write-tree"])).toBe(savedIndex.tree);
      expect(await text(git, ["status", "--short"], { env: { GIT_OPTIONAL_LOCKS: "0" } })).toBe(
        "MM tracked.txt",
      );
      expect(
        await text(git, ["diff", "--cached", "--", "tracked.txt"], {
          env: { GIT_OPTIONAL_LOCKS: "0" },
        }),
      ).toContain("-base\n+turn");
      expect(
        await text(git, ["diff", "--", "tracked.txt"], { env: { GIT_OPTIONAL_LOCKS: "0" } }),
      ).toContain("-turn\n+base");
      const indexBeforeRedo = await readFile(savedIndexPath);

      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
      expect(await readFile(savedIndexPath)).toEqual(indexBeforeRedo);
      expect(await text(git, ["write-tree"])).toBe(savedIndex.tree);
      expect(await text(git, ["status", "--short"], { env: { GIT_OPTIONAL_LOCKS: "0" } })).toBe(
        "M  tracked.txt",
      );
      expect(
        await text(git, ["diff", "--cached", "--", "tracked.txt"], {
          env: { GIT_OPTIONAL_LOCKS: "0" },
        }),
      ).toContain("-base\n+turn");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // Git for Windows reads and writes through a junction as through a folder:
  // undoing a turn that created one deleted the files it points at.
  it.runIf(process.platform === "win32")(
    "refuses to restore through a junction created during the turn",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      const outside = await mkdtemp(join(tmpdir(), "omp-undo-redo-outside-"));
      try {
        await initializeBranch(git, cwd);
        await writeFile(join(outside, "keep.txt"), "outside\n");
        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "junction", defaultPool));
        await symlink(outside, join(cwd, "shared"), "junction");
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );
        const linked = { status: "linked", linkedFiles: ["shared/keep.txt"] };

        expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash, true)).toEqual(
          linked,
        );
        expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual(linked);
        // Redo writes the same path: refused too, not "already exists".
        expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual(linked);
        expect((await lstat(join(cwd, "shared"))).isSymbolicLink()).toBe(true);
        expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("outside\n");
      } finally {
        await rm(cwd, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  // The link is deleted by the same patch that recreates the folder below it.
  it.runIf(process.platform !== "win32")(
    "undoes and redoes a folder swapped for a symlink during the turn",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      const outside = await mkdtemp(join(tmpdir(), "omp-undo-redo-outside-"));
      try {
        await initializeBranch(git, cwd);
        await writeFile(join(outside, "keep.txt"), "outside\n");
        // Same name as the folder's file: redo must not read it through the new link.
        await writeFile(join(outside, "a.ts"), "outside a\n");
        await mkdir(join(cwd, "lib"));
        await writeFile(join(cwd, "lib", "a.ts"), "a\n");
        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "swap", defaultPool));
        await rm(join(cwd, "lib"), { recursive: true });
        await symlink(outside, join(cwd, "lib"), "dir");
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );

        const undone = await applyCheckpoint(snap, after.afterHash, after.beforeHash);
        expect(undone).toMatchObject({ status: "applied" });
        expect((await lstat(join(cwd, "lib"))).isDirectory()).toBe(true);
        expect(await readFile(join(cwd, "lib", "a.ts"), "utf8")).toBe("a\n");
        expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("outside\n");
        expect((await readdir(outside)).sort()).toEqual(["a.ts", "keep.txt"]);

        const redone = await applyCheckpoint(snap, after.beforeHash, after.afterHash);
        expect(redone).toMatchObject({ status: "applied" });
        expect((await lstat(join(cwd, "lib"))).isSymbolicLink()).toBe(true);
        expect(await readFile(join(outside, "a.ts"), "utf8")).toBe("outside a\n");
        expect((await readdir(outside)).sort()).toEqual(["a.ts", "keep.txt"]);
      } finally {
        await rm(cwd, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    },
  );

  // Runs everywhere: a file swapped for a folder is the same D + A shape and
  // must not read as a deletion that lingered.
  it("undoes and redoes a file swapped for a folder during the turn", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "lib"), "file\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "file-folder", defaultPool));
      await rm(join(cwd, "lib"));
      await mkdir(join(cwd, "lib"));
      await writeFile(join(cwd, "lib", "a.ts"), "a\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await readFile(join(cwd, "lib"), "utf8")).toBe("file\n");
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toMatchObject({
        status: "applied",
      });
      expect(await readFile(join(cwd, "lib", "a.ts"), "utf8")).toBe("a\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // `git apply` checks a created path against the worktree before it deletes
  // anything, and a case-insensitive file system serves the deleted path to
  // it under the new case: a case-only rename always read as a conflict.
  it.runIf(process.platform === "win32" || process.platform === "darwin")(
    "undoes and redoes a case-only rename",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      try {
        await initializeBranch(git, cwd);
        const contents = await readFile(join(cwd, "tracked.txt"), "utf8");
        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "case", defaultPool));
        // Committed: a snapshot seeds from HEAD, whose entry otherwise keeps
        // the old case under `core.ignorecase`.
        await git(["mv", "tracked.txt", "Tracked.txt"]);
        await git(["commit", "-qm", "rename"]);
        await writeFile(join(cwd, "other.txt"), "other\n");
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );
        const applied = {
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: ["Tracked.txt", "other.txt", "tracked.txt"],
        };

        expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash, true)).toEqual(
          applied,
        );
        expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual(applied);
        expect((await readdir(cwd)).filter((name) => name !== ".git")).toEqual(["tracked.txt"]);
        expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe(contents);
        expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash, true)).toEqual(
          applied,
        );
        expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual(applied);
        expect((await readdir(cwd)).filter((name) => name !== ".git").sort()).toEqual([
          "Tracked.txt",
          "other.txt",
        ]);
        expect(await readFile(join(cwd, "Tracked.txt"), "utf8")).toBe(contents);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  // Windows caps a command line at 32,767 characters.
  it.runIf(process.platform === "win32" || process.platform === "darwin")(
    "undoes and redoes a case-only rename of a folder too big for one command line",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      // The local runner reports a command that could not start as exit 1.
      const restoring = createGitRunner(cwd, { env: snap.env });
      try {
        const files = Array.from({ length: 900 }, (_, i) => `component-with-a-long-name-${i}.ts`);
        await mkdir(join(cwd, "lib"));
        await Promise.all(files.map((name) => writeFile(join(cwd, "lib", name), `${name}\n`)));
        await initializeBranch(git, cwd);
        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "case-folder", defaultPool));
        await git(["mv", "lib", "lib-moving"]);
        await git(["mv", "lib-moving", "Lib"]);
        await git(["commit", "-qm", "rename"]);
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );

        for (const [source, target, folder] of [
          [after.afterHash, after.beforeHash, "lib"],
          [after.beforeHash, after.afterHash, "Lib"],
        ] as const) {
          const applied = await applyCheckpoint(restoring, source, target);
          expect(applied.status).toBe("applied");
          expect((await readdir(cwd)).filter((name) => name !== ".git").sort()).toEqual(
            [folder, "tracked.txt"].sort(),
          );
          expect((await readdir(join(cwd, folder))).sort()).toEqual([...files].sort());
          expect(await readFile(join(cwd, folder, files[899]!), "utf8")).toBe(`${files[899]}\n`);
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("navigates a completed turn with no file changes", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const beforeHead = await text(git, ["rev-parse", "HEAD"]);
      const beforeRefs = await branchRefs(git);
      const beforeIndex = await indexState(git, cwd);
      const beforeContents = await readFile(join(cwd, "tracked.txt"), "utf8");

      const pending = pendingCheckpoint(await prepareBeforeTurn(snap, "empty-turn", defaultPool));
      expect(pending).not.toBeNull();
      if (!pending) return;
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, pending, "u1", "a1", defaultPool),
      );
      expect(checkpoint).not.toBeNull();
      if (!checkpoint) return;
      expect(await text(snap, ["rev-parse", `${checkpoint.beforeHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${checkpoint.afterHash}^{tree}`]),
      );

      const navigated: string[] = [];
      const navigationPort: NavigationPort = {
        getLeafId: () => "a1",
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async (targetId) => {
          navigated.push(targetId);
          return { cancelled: false };
        },
      };
      const navigation = new SessionNavigation(navigationPort, () => snap);
      await navigation.recordTurnEnd(checkpoint);

      expect((await navigation.undo()).status).toBe("moved");
      expect(navigated).toEqual(["u1"]);
      expect((await navigation.redo()).status).toBe("moved");
      expect(navigated).toEqual(["u1", "a1"]);

      expect(await text(git, ["rev-parse", "HEAD"])).toBe(beforeHead);
      expect(await branchRefs(git)).toBe(beforeRefs);
      expect(await indexState(git, cwd)).toEqual(beforeIndex);
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe(beforeContents);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("navigates a turn that changes only ignored files", async () => {
    const { cwd, git, snap } = await makeRepo();
    const ignoredPath = join(cwd, "ignored.txt");
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, ".gitignore"), "ignored.txt\n");
      await git(["add", ".gitignore"]);
      await git(["commit", "-qm", "ignore fixture"]);
      const beforeHead = await text(git, ["rev-parse", "HEAD"]);
      const beforeRefs = await branchRefs(git);
      const beforeIndex = await indexState(git, cwd);
      const beforeContents = await readFile(join(cwd, "tracked.txt"), "utf8");

      const pending = pendingCheckpoint(await prepareBeforeTurn(snap, "ignored-turn", defaultPool));
      expect(pending).not.toBeNull();
      if (!pending) return;
      await writeFile(ignoredPath, "ignored after turn\n");
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, pending, "u1", "a1", defaultPool),
      );
      expect(checkpoint).not.toBeNull();
      if (!checkpoint) return;
      expect(await text(snap, ["rev-parse", `${checkpoint.beforeHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${checkpoint.afterHash}^{tree}`]),
      );

      const navigated: string[] = [];
      const navigationPort: NavigationPort = {
        getLeafId: () => "a1",
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async (targetId) => {
          navigated.push(targetId);
          return { cancelled: false };
        },
      };
      const navigation = new SessionNavigation(navigationPort, () => snap);
      await navigation.recordTurnEnd(checkpoint);

      expect((await navigation.undo()).status).toBe("moved");
      expect(navigated).toEqual(["u1"]);
      expect((await navigation.redo()).status).toBe("moved");
      expect(navigated).toEqual(["u1", "a1"]);

      expect(await text(git, ["rev-parse", "HEAD"])).toBe(beforeHead);
      expect(await branchRefs(git)).toBe(beforeRefs);
      expect(await indexState(git, cwd)).toEqual(beforeIndex);
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe(beforeContents);
      expect(await readFile(ignoredPath, "utf8")).toBe("ignored after turn\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  // Case-insensitive file systems serve `.GITIGNORE` to git as `.gitignore`.
  it.each([
    ".gitignore",
    ...(process.platform === "win32" || process.platform === "darwin" ? [".GITIGNORE"] : []),
  ])(
    "keeps a pre-existing ignored file across undo/redo of a turn that un-ignores it (%s)",
    async (rulesFile) => {
      const { cwd, git, snap } = await makeRepo();
      const envPath = join(cwd, ".env");
      try {
        await initializeBranch(git, cwd);
        await writeFile(join(cwd, rulesFile), ".env\n");
        await git(["add", rulesFile]);
        await git(["commit", "-qm", "ignore fixture"]);
        await writeFile(envPath, "SECRET=1\n");

        const pending = pendingCheckpoint(
          await prepareBeforeTurn(snap, "unignore-turn", defaultPool),
        );
        await writeFile(join(cwd, rulesFile), "# cleaned\n");
        const checkpoint = completedCheckpoint(
          await finishAfterTurn(snap, pending, null, null, defaultPool),
        );

        // `.env` is pinned to its on-disk state, so only the rules file is restored.
        await expect(
          applyCheckpoint(snap, checkpoint.afterHash, checkpoint.beforeHash),
        ).resolves.toEqual({
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: [rulesFile],
        });
        expect(await readFile(join(cwd, rulesFile), "utf8")).toBe(".env\n");
        expect(await readFile(envPath, "utf8")).toBe("SECRET=1\n");

        await expect(
          applyCheckpoint(snap, checkpoint.beforeHash, checkpoint.afterHash),
        ).resolves.toEqual({
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: [rulesFile],
        });
        expect(await readFile(join(cwd, rulesFile), "utf8")).toBe("# cleaned\n");
        expect(await readFile(envPath, "utf8")).toBe("SECRET=1\n");

        await releaseCheckpoint(snap, checkpoint);
        await releasePersistentSnapshotIndices(["unignore-turn"]);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("keeps a pre-existing ignored file across undo/redo of a turn that force-adds it", async () => {
    const { cwd, git, snap } = await makeRepo();
    const envPath = join(cwd, ".env");
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, ".gitignore"), ".env\n");
      await git(["add", ".gitignore"]);
      await git(["commit", "-qm", "ignore fixture"]);
      await writeFile(envPath, "SECRET=1\n");

      const pending = pendingCheckpoint(
        await prepareBeforeTurn(snap, "force-add-turn", defaultPool),
      );
      await git(["add", "-f", ".env"]);
      await git(["commit", "-qm", "track env"]);
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, pending, null, null, defaultPool),
      );

      // No `.gitignore` changed, yet `.env` is only in the after snapshot.
      await expect(
        applyCheckpoint(snap, checkpoint.afterHash, checkpoint.beforeHash),
      ).resolves.toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: [],
      });
      expect(await readFile(envPath, "utf8")).toBe("SECRET=1\n");

      await expect(
        applyCheckpoint(snap, checkpoint.beforeHash, checkpoint.afterHash),
      ).resolves.toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: [],
      });
      expect(await readFile(envPath, "utf8")).toBe("SECRET=1\n");

      await releaseCheckpoint(snap, checkpoint);
      await releasePersistentSnapshotIndices(["force-add-turn"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps an ignored file when git is killed while checking the ignore rules", async () => {
    // Regression: the runner turned a signal kill into a plain exit 1, which
    // `check-ignore` uses for "none ignored", so undo deleted the file.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, ".gitignore"), ".env\n");
      await git(["add", ".gitignore"]);
      await git(["commit", "-qm", "ignore fixture"]);
      await writeFile(join(cwd, ".env"), "SECRET=1\n");

      const pending = pendingCheckpoint(
        await prepareBeforeTurn(snap, "killed-ignore-turn", defaultPool),
      );
      await writeFile(join(cwd, ".gitignore"), "");
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      const { afterHash, beforeHash } = completedCheckpoint(
        await finishAfterTurn(snap, pending, null, null, defaultPool),
      );

      let kills = 0;
      const spawnGit = ((command: string, args: string[], options: SpawnOptions) => {
        const child = spawn(command, args, options);
        if (args.includes("check-ignore") && child.kill("SIGKILL")) kills += 1;
        return child;
      }) as typeof spawn;
      const dying = createGitRunner(cwd, { env: snap.env, spawnGit });

      expect(await applyCheckpoint(dying, afterHash, beforeHash)).toEqual({ status: "failed" });
      expect(kills).toBeGreaterThan(0);
      expect(await readFile(join(cwd, ".env"), "utf8")).toBe("SECRET=1\n");
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
      await releasePersistentSnapshotIndices(["killed-ignore-turn"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("diffs the two snapshots once for a restore with nothing pinned", async () => {
    const { cwd, git, snap } = await makeRepo();
    const diffTrees: string[][] = [];
    const recording = Object.assign(
      async (args: string[], options?: Parameters<GitRunner>[1]) => {
        if (args.includes("diff-tree")) diffTrees.push(args);
        return snap(args, options);
      },
      { cwd, env: snap.env },
    ) satisfies GitRunner;
    try {
      await initializeBranch(git, cwd);
      const pending = pendingCheckpoint(
        await prepareBeforeTurn(snap, "one-diff-tree", defaultPool),
      );
      await writeFile(join(cwd, "added.txt"), "turn\n");
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, pending, null, null, defaultPool),
      );

      expect(
        await applyCheckpoint(recording, checkpoint.afterHash, checkpoint.beforeHash),
      ).toMatchObject({ status: "applied", restoredFiles: ["added.txt"] });
      expect(diffTrees).toHaveLength(1);

      await releaseCheckpoint(snap, checkpoint);
      await releasePersistentSnapshotIndices(["one-diff-tree"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each(["info/exclude", "core.excludesFile"])(
    "keeps a pre-existing excluded file across undo/redo of a turn that edits %s",
    async (source) => {
      const { cwd, git, snap } = await makeRepo();
      const envPath = join(cwd, ".env");
      const rules =
        source === "info/exclude"
          ? resolve(cwd, await text(git, ["rev-parse", "--git-path", "info/exclude"]))
          : join(cwd, "..", `${cwd.slice(cwd.lastIndexOf(sep) + 1)}-excludes`);
      try {
        await initializeBranch(git, cwd);
        if (source === "core.excludesFile") {
          await git(["config", "core.excludesFile", rules.replaceAll("\\", "/")]);
        }
        await mkdir(join(rules, ".."), { recursive: true });
        await writeFile(rules, "# excludes\n.env\n");
        await writeFile(envPath, "SECRET=1\n");

        const pending = pendingCheckpoint(
          await prepareBeforeTurn(snap, "exclude-turn", defaultPool),
        );
        // A negation today must not override the rule the before snapshot ran under.
        await writeFile(rules, "!.env\n");
        const checkpoint = completedCheckpoint(
          await finishAfterTurn(snap, pending, null, null, defaultPool),
        );

        // Only the after snapshot holds `.env`; no tree's ignore rules exclude it.
        for (const [from, to] of [
          [checkpoint.afterHash, checkpoint.beforeHash],
          [checkpoint.beforeHash, checkpoint.afterHash],
        ] as const) {
          await expect(applyCheckpoint(snap, from, to)).resolves.toEqual({
            status: "applied",
            nestedRepositories: [],
            unreadableFiles: [],
            restoredFiles: [],
          });
          expect(await readFile(envPath, "utf8")).toBe("SECRET=1\n");
        }

        await releaseCheckpoint(snap, checkpoint);
        await releasePersistentSnapshotIndices(["exclude-turn"]);
      } finally {
        await rm(cwd, { recursive: true, force: true });
        if (source === "core.excludesFile") await rm(rules, { force: true });
      }
    },
  );

  it("reuses and normalizes the alternate index without changing fresh snapshot semantics", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "headonly.txt"), "tracked before deletion\n");
      await git(["add", "headonly.txt"]);
      await git(["commit", "-qm", "tracked deletion fixture"]);
      await rm(join(cwd, "headonly.txt"));
      await writeFile(join(cwd, "candidate.txt"), "untracked before turn\n");

      const commands: string[][] = [];
      const gitWrapper = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          commands.push(args);
          return snap(args, options);
        },
        { cwd, env: snap.env },
      ) satisfies GitRunner;
      const before = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, "normalized-index", defaultPool),
      );
      const leaseDirectory = before.snapshotIndexLease?.directory;
      expect(leaseDirectory).toBeDefined();
      if (!leaseDirectory) return;
      await expect(stat(leaseDirectory)).resolves.toBeDefined();

      await writeFile(join(cwd, ".gitignore"), "candidate.txt\nheadonly.txt\n");
      await writeFile(join(cwd, "headonly.txt"), "tracked after recreation\n");
      const after = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before, null, null, defaultPool),
      );

      expect(commands.some((args) => args.includes("diff-index"))).toBe(true);
      // With cross-turn index reuse the lease is retained after the after-snapshot
      // (not deleted) so the next turn can reuse it for a cheap before snapshot.
      await expect(stat(leaseDirectory)).resolves.toBeDefined();
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "fresh-ground-truth", defaultPool),
      );
      expect(await text(snap, ["rev-parse", `${after.afterHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );
      expect(await text(snap, ["ls-tree", "-r", "--name-only", after.afterHash])).toContain(
        "headonly.txt",
      );
      expect(await text(snap, ["ls-tree", "-r", "--name-only", after.afterHash])).not.toContain(
        "candidate.txt",
      );

      const freshLeaseDirectory = fresh.snapshotIndexLease?.directory;
      await releasePendingCheckpoint(snap, fresh, defaultPool);
      if (freshLeaseDirectory) await expect(stat(freshLeaseDirectory)).rejects.toThrow();
      await releaseCheckpoint(snap, after);
      // Clean up the persisted lease from this test's session.
      await releasePersistentSnapshotIndices(["normalized-index", "fresh-ground-truth"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("skips index reset when retained membership already matches HEAD", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const commands: string[][] = [];
      const gitWrapper = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          commands.push(args);
          return snap(args, options);
        },
        { cwd, env: snap.env },
      ) satisfies GitRunner;

      const before = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, "empty-normalization", defaultPool),
      );
      const after = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before, null, null, defaultPool),
      );

      expect(commands.some((args) => args.includes("diff-index"))).toBe(true);
      expect(commands.some((args) => args.includes("reset"))).toBe(false);
      await releaseCheckpoint(snap, after);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps untracked files in the HEAD-based index instead of resetting them", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "born-untracked";
    const commands: string[][] = [];
    const gitWrapper = Object.assign(
      async (args: string[], options?: Parameters<GitRunner>[1]) => {
        commands.push(args);
        return snap(args, options);
      },
      { cwd, env: snap.env },
    ) satisfies GitRunner;
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "tracked-ignored.txt"), "tracked\n");
      await git(["add", "tracked-ignored.txt"]);
      await git(["commit", "-qm", "tracked fixture"]);
      await writeFile(join(cwd, "untracked.txt"), "untracked\n");
      await writeFile(join(cwd, "ignored-later.txt"), "untracked\n");
      const before1 = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, sessionId, defaultPool),
      );
      const after1 = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before1, null, null, defaultPool),
      );
      expect(commands.some((args) => args.includes("reset"))).toBe(false);

      commands.length = 0;
      const before2 = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, sessionId, defaultPool),
      );
      expect(before2.snapshotIndexLease?.directory).toBe(before1.snapshotIndexLease?.directory);
      expect(commands.some((args) => args.includes("reset"))).toBe(false);

      // An untracked file that becomes ignored leaves the tree; a HEAD-tracked
      // one stays, exactly as in a fresh snapshot.
      await writeFile(join(cwd, ".gitignore"), "ignored-later.txt\ntracked-ignored.txt\n");
      const after2 = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before2, null, null, defaultPool),
      );
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "born-ground-truth", defaultPool),
      );
      expect(await text(snap, ["rev-parse", `${after2.afterHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );
      const names = await text(snap, ["ls-tree", "-r", "--name-only", after2.afterHash]);
      expect(names).toContain("untracked.txt");
      expect(names).toContain("tracked-ignored.txt");
      expect(names).not.toContain("ignored-later.txt");

      await releasePendingCheckpoint(snap, fresh, defaultPool);
      await releaseCheckpoint(snap, after1);
      await releaseCheckpoint(snap, after2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId, "born-ground-truth"]);
    }
  });

  it("captures a nested repository's files once its .git is removed", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "stale-gitlink";
    const sub = join(cwd, "sub");
    const subGit = gitRunner(sub);
    try {
      await initializeBranch(git, cwd);
      await mkdir(sub);
      await subGit(["init", "-q"]);
      await writeFile(join(sub, "f.txt"), "nested\n");
      await subGit(["add", "f.txt"]);
      await subGit([
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "s",
      ]);
      const before1 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      const after1 = completedCheckpoint(
        await finishAfterTurn(snap, before1, null, null, defaultPool),
      );
      expect(await text(snap, ["ls-tree", after1.afterHash, "sub"])).toMatch(/^160000 /);

      // The folder stops being a repository: its files must be captured again,
      // or a later turn's edits inside it could not be undone.
      await rm(join(sub, ".git"), { recursive: true, force: true });
      await writeFile(join(sub, "f.txt"), "edited\n");
      const before2 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before2.snapshotIndexLease?.directory).toBe(before1.snapshotIndexLease?.directory);
      expect(await text(snap, ["show", `${before2.beforeHash}:sub/f.txt`])).toBe("edited");
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "stale-gitlink-truth", defaultPool),
      );
      expect(await text(snap, ["rev-parse", `${before2.beforeHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );

      await releasePendingCheckpoint(snap, fresh, defaultPool);
      await releasePendingCheckpoint(snap, before2, defaultPool);
      await releaseCheckpoint(snap, after1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId, "stale-gitlink-truth"]);
    }
  });

  // Untracked: the before tree has no `app.db` entry, so undo would delete it.
  // Tracked: it keeps HEAD's stale blob, so undo would rewrite it to `v0`. The
  // file differs from HEAD so no index stat data vouches for it unread.
  // Root reads mode-000 files, so the POSIX lock does not hold there.
  for (const tracked of [false, true]) {
    it.skipIf(process.getuid?.() === 0)(
      `snapshots around ${tracked ? "a tracked" : "an untracked"} file git cannot read and leaves it alone on restore`,
      async () => {
        const { cwd, git, snap } = await makeRepo();
        const sessionId = `unreadable-file-${tracked}`;
        const db = join(cwd, "app.db");
        try {
          if (tracked) await writeFile(db, "v0 committed\n");
          await initializeBranch(git, cwd);
          await writeFile(db, "v1\n");
          // Locked during the before-snapshot only.
          const unlock = await lockFile(db);
          let before: PendingGitCheckpoint;
          try {
            before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
          } finally {
            await unlock();
          }
          await writeFile(join(cwd, "tracked.txt"), "turn\n");
          await writeFile(db, "v2\n");
          const after = completedCheckpoint(
            await finishAfterTurn(snap, before, null, null, defaultPool),
          );

          const notRestored = {
            nestedRepositories: [],
            unreadableFiles: ["app.db"],
            restoredFiles: ["tracked.txt"],
          };
          expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
            status: "applied",
            ...notRestored,
          });
          expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("base\n");
          expect(await readFile(db, "utf8")).toBe("v2\n");
          expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
            status: "applied",
            ...notRestored,
          });
          expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
          expect(await readFile(db, "utf8")).toBe("v2\n");
          await releaseCheckpoint(snap, after);
        } finally {
          await rm(cwd, { recursive: true, force: true });
          await releasePersistentSnapshotIndices([sessionId]);
        }
      },
    );
  }

  // `add -A` warns and exits 0 on a folder it cannot open, dropping its
  // entries: undo would delete the folder's files and report full success.
  // Windows: a path past MAX_PATH under `core.longpaths=false`; elsewhere mode
  // 000, which root ignores. Unopenable during the before-snapshot only.
  // Replaced: the turn puts a file where git could not open the folder.
  for (const replaced of [false, true]) {
    it.skipIf(process.getuid?.() === 0)(
      `snapshots around a folder git cannot open and leaves it alone on restore${replaced ? " when a file replaces it" : ""}`,
      async () => {
        const { cwd, git, snap } = await makeRepo();
        const sessionId = `unopened-folder-${replaced}`;
        const windows = process.platform === "win32";
        const folder = windows
          ? Array.from({ length: 6 }, (_, index) => `${"d".repeat(50)}${index}`).join("/")
          : "locked";
        const onDisk = (path: string) => toNamespacedPath(join(cwd, path));
        try {
          await mkdir(onDisk(folder), { recursive: true });
          await writeFile(onDisk(`${folder}/kept.txt`), "v0\n");
          await git(["config", "core.longpaths", "true"]);
          await initializeBranch(git, cwd);
          const lock = async (locked: boolean) => {
            if (windows) await git(["config", "core.longpaths", String(!locked)]);
            else await chmod(join(cwd, folder), locked ? 0o000 : 0o755);
          };
          await writeFile(onDisk(`${folder}/kept.txt`), "v1\n");
          await lock(true);
          let before: PendingGitCheckpoint;
          try {
            before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
          } finally {
            await lock(false);
          }
          const message = await text(snap, ["log", "-1", "--format=%B", before.beforeHash]);
          const unopened = /^Unreadable directory outside snapshot: (.+)$/m.exec(message)?.[1];
          expect(unopened).toBeDefined();
          expect(unopened!.endsWith("/")).toBe(true);
          expect(`${folder}/`.startsWith(unopened!)).toBe(true);
          // Each path the turn leaves on disk, which no restore may touch.
          const left: Record<string, string> = replaced
            ? { [unopened!.slice(0, -1)]: "turn\n" }
            : { [`${folder}/kept.txt`]: "v1\n", [`${folder}/added.txt`]: "turn\n" };
          if (replaced) await rm(onDisk(unopened!), { recursive: true });
          await writeFile(join(cwd, "tracked.txt"), "turn\n");
          for (const [path, content] of Object.entries(left)) {
            await writeFile(onDisk(path), content);
          }
          const after = completedCheckpoint(
            await finishAfterTurn(snap, before, null, null, defaultPool),
          );

          const notRestored = {
            nestedRepositories: [],
            unreadableFiles: [unopened],
            restoredFiles: ["tracked.txt"],
          };
          for (const [source, target, tracked] of [
            [after.afterHash, after.beforeHash, "base\n"],
            [after.beforeHash, after.afterHash, "turn\n"],
          ] as const) {
            expect(await applyCheckpoint(snap, source, target)).toEqual({
              status: "applied",
              ...notRestored,
            });
            expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe(tracked);
            for (const [path, content] of Object.entries(left)) {
              expect(await readFile(onDisk(path), "utf8")).toBe(content);
            }
          }
          await releaseCheckpoint(snap, after);
        } finally {
          await rm(toNamespacedPath(cwd), { recursive: true, force: true });
          await releasePersistentSnapshotIndices([sessionId]);
        }
      },
    );
  }

  // git prints the folder unquoted, so a newline splits its warning and any
  // other control character prints as "?": the snapshot must fail rather than
  // leave the folder unfenced. POSIX only: Windows names cannot hold either.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["a\nb", "a\u0001b"])(
    "fails the snapshot when an unopenable folder's name is %j",
    async (name) => {
      const { cwd, git, snap } = await makeRepo();
      const sessionId = `unopened-folder-${name.charCodeAt(1)}`;
      const folder = join(cwd, name);
      try {
        await initializeBranch(git, cwd);
        await mkdir(folder);
        await writeFile(join(folder, "kept.txt"), "v1\n");
        await chmod(folder, 0o000);
        try {
          expect(await prepareBeforeTurn(snap, sessionId, defaultPool)).toEqual({
            status: "session_only",
            reason: "before_snapshot_failed",
          });
        } finally {
          await chmod(folder, 0o755);
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
        await releasePersistentSnapshotIndices([sessionId]);
      }
    },
  );

  // Tree paths are read as text, so a pin for a name that is not UTF-8 would
  // land on its U+FFFD spelling: undo would delete the real file and create
  // that one. The restore must refuse and write nothing. Linux only: Windows
  // and APFS names are always Unicode; root reads mode-000 folders.
  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "refuses a restore that would pin a non-UTF-8 path under an unopened folder",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      const sessionId = "unopened-folder-non-utf8";
      const folder = join(cwd, "locked");
      const file = Buffer.concat([Buffer.from(`${folder}/a`), Buffer.from([0xff, 0x62])]);
      try {
        await initializeBranch(git, cwd);
        await mkdir(folder);
        await chmod(folder, 0o000);
        let before: PendingGitCheckpoint;
        try {
          before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
        } finally {
          await chmod(folder, 0o755);
        }
        await writeFile(file, "turn\n");
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );
        expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
          status: "failed",
        });
        expect(await readFile(file, "utf8")).toBe("turn\n");
        expect(await readdir(folder)).toHaveLength(1);
        await releaseCheckpoint(snap, after);
      } finally {
        await rm(cwd, { recursive: true, force: true });
        await releasePersistentSnapshotIndices([sessionId]);
      }
    },
  );

  it("reuses the persisted alternate index across consecutive turns to avoid a full re-hash", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "cross-turn-reuse";
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "tracked.txt"), "initial\n");
      await git(["add", "tracked.txt"]);
      await git(["commit", "-qm", "initial"]);

      // First turn: seeds the persistent index (full add -A) and retains it.
      const before1 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      const after1 = completedCheckpoint(
        await finishAfterTurn(snap, before1, null, null, defaultPool),
      );
      const leaseDirectory1 = before1.snapshotIndexLease?.directory;
      expect(leaseDirectory1).toBeDefined();
      if (!leaseDirectory1) return;
      await expect(stat(leaseDirectory1)).resolves.toBeDefined();

      // Second turn, same session, no file changes: the before snapshot must
      // reuse the same index (no fresh read-tree seeding) and reflect the
      // unchanged worktree, so its tree equals the previous after tree.
      const before2 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before2.snapshotIndexLease?.directory).toBe(leaseDirectory1);
      // Commit hashes embed the message + timestamp, so compare the captured
      // trees: with an unchanged worktree the reused index must reproduce the
      // previous turn's after-tree exactly.
      const tree = (hash: string) => text(snap, ["rev-parse", `${hash}^{tree}`]);
      expect(await tree(before2.beforeHash)).toBe(await tree(after1.afterHash));
      const after2 = completedCheckpoint(
        await finishAfterTurn(snap, before2, null, null, defaultPool),
      );
      expect(await tree(after2.afterHash)).toBe(await tree(after1.afterHash));

      // A change made between turns is still captured on the next before pass.
      await writeFile(join(cwd, "tracked.txt"), "mutated between turns\n");
      const before3 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before3.snapshotIndexLease?.directory).toBe(leaseDirectory1);
      const after3 = completedCheckpoint(
        await finishAfterTurn(snap, before3, null, null, defaultPool),
      );
      expect(await text(snap, ["show", `${after3.afterHash}:tracked.txt`])).toBe(
        "mutated between turns",
      );

      await releaseCheckpoint(snap, after1);
      await releaseCheckpoint(snap, after2);
      await releaseCheckpoint(snap, after3);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it.each<{ head: string; inherited: Record<string, string> }>([
    { head: "born", inherited: {} },
    { head: "unborn", inherited: {} },
    // Inherited global pathspec settings must not fail the reused snapshot.
    { head: "born", inherited: { GIT_GLOB_PATHSPECS: "1" } },
    { head: "unborn", inherited: { GIT_LITERAL_PATHSPECS: "1" } },
    { head: "born", inherited: { GIT_ICASE_PATHSPECS: "1" } },
    { head: "born", inherited: { GIT_NOGLOB_PATHSPECS: "1" } },
    // Inherited commit identity and dates must not fail `commit-tree`. Unborn:
    // the test's own `git commit` for a born HEAD would read them.
    { head: "unborn", inherited: { GIT_AUTHOR_DATE: "garbage" } },
    { head: "unborn", inherited: { GIT_COMMITTER_DATE: "garbage" } },
    { head: "unborn", inherited: { GIT_AUTHOR_NAME: "" } },
  ])(
    "drops reused-index entries that became ignored, as a fresh snapshot would ($head HEAD, $inherited)",
    async ({ head, inherited }) => {
      const { cwd, git, snap } = await makeRepo();
      // A subdirectory session: candidate paths are root relative, the cwd is not.
      // The production runner: it owns what an inherited environment reaches git.
      const nested = join(cwd, "nested");
      const nestedSnap = createGitRunner(nested, { env: await snapshotEnv(cwd) });
      const sessionId = `became-ignored-${head}-${Object.keys(inherited).join()}`;
      const freshId = `${sessionId}-fresh`;
      try {
        for (const [name, value] of Object.entries(inherited)) vi.stubEnv(name, value);
        await mkdir(nested);
        await writeFile(join(nested, "inside.txt"), "inside\n");
        await writeFile(join(cwd, "tracked.log"), "tracked\n");
        if (head === "born") {
          await initializeBranch(git, cwd);
        }
        // A born HEAD tracks tracked.log, which keeps it; an unborn one tracks nothing.
        const headTracked = head === "born" ? ["tracked.log"] : [];
        const untrackedLog = head === "born" ? [] : ["tracked.log"];
        await mkdir(join(cwd, "build", "sub"), { recursive: true });
        await writeFile(join(cwd, "build", "sub", "out [1].bin"), "artifact\n");
        await writeFile(join(cwd, "ünï cödé.tmp"), "scratch\n");
        await writeFile(join(cwd, "untracked.log"), "log\n");
        await writeFile(join(cwd, "keep.txt"), "keep\n");
        const names = async (hash: string) =>
          (await text(snap, ["ls-tree", "-r", "-z", "--name-only", hash])).split("\0");

        const before1 = pendingCheckpoint(
          await prepareBeforeTurn(nestedSnap, sessionId, defaultPool),
        );
        const after1 = completedCheckpoint(
          await finishAfterTurn(nestedSnap, before1, null, null, defaultPool),
        );
        expect(await names(after1.afterHash)).toEqual(
          expect.arrayContaining(["build/sub/out [1].bin", "ünï cödé.tmp", "untracked.log"]),
        );

        // Directory-only, basename and info/exclude rules.
        await writeFile(join(cwd, ".gitignore"), "build/\n*.log\n");
        await mkdir(join(cwd, ".git", "info"), { recursive: true });
        await writeFile(join(cwd, ".git", "info", "exclude"), "*.tmp\n");
        const before2 = pendingCheckpoint(
          await prepareBeforeTurn(nestedSnap, sessionId, defaultPool),
        );
        expect(before2.snapshotIndexLease?.directory).toBe(before1.snapshotIndexLease?.directory);
        const fresh = pendingCheckpoint(await prepareBeforeTurn(nestedSnap, freshId, defaultPool));
        const kept = await names(before2.beforeHash);
        expect(kept).toEqual(
          expect.arrayContaining([".gitignore", "keep.txt", "nested/inside.txt", ...headTracked]),
        );
        for (const gone of [
          "build/sub/out [1].bin",
          "ünï cödé.tmp",
          "untracked.log",
          ...untrackedLog,
        ]) {
          expect(kept).not.toContain(gone);
        }
        expect(await text(snap, ["rev-parse", `${before2.beforeHash}^{tree}`])).toBe(
          await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
        );

        await releasePendingCheckpoint(snap, before2, defaultPool);
        await releasePendingCheckpoint(snap, fresh, defaultPool);
        await releaseCheckpoint(snap, after1);
      } finally {
        vi.unstubAllEnvs();
        await rm(cwd, { recursive: true, force: true });
        await releasePersistentSnapshotIndices([sessionId, freshId]);
      }
    },
  );

  it("pools the fallback after-snapshot's index when HEAD moves during a turn", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "head-moved-fallback";
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "tracked.txt"), "initial\n");
      await git(["add", "tracked.txt"]);
      await git(["commit", "-qm", "initial"]);

      const before1 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      const staleDirectory = before1.snapshotIndexLease?.directory;
      expect(staleDirectory).toBeDefined();
      // The turn commits: the lease baseline no longer matches HEAD.
      await writeFile(join(cwd, "tracked.txt"), "committed in turn\n");
      await git(["commit", "-qam", "turn commit"]);
      await writeFile(join(cwd, "untracked.txt"), "untracked\n");
      const after1 = completedCheckpoint(
        await finishAfterTurn(snap, before1, null, null, defaultPool),
      );
      await expect(stat(staleDirectory!)).rejects.toThrow();

      const commands: string[][] = [];
      const gitWrapper = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          commands.push(args);
          return snap(args, options);
        },
        { cwd, env: snap.env },
      ) satisfies GitRunner;
      // Next turn reuses the fallback's index instead of reseeding from HEAD.
      const before2 = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, sessionId, defaultPool),
      );
      expect(commands.some((args) => args.includes("read-tree"))).toBe(false);
      expect(before2.snapshotIndexLease?.directory).toBeDefined();
      expect(before2.snapshotIndexLease?.directory).not.toBe(staleDirectory);
      const tree = (hash: string) => text(snap, ["rev-parse", `${hash}^{tree}`]);
      expect(await tree(before2.beforeHash)).toBe(await tree(after1.afterHash));

      await releasePendingCheckpoint(snap, before2, defaultPool);
      await expect(stat(before2.snapshotIndexLease!.directory)).rejects.toThrow();
      await releaseCheckpoint(snap, after1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it("never shares one alternate index between a running turn and the next turn's before snapshot", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "overlapping-turns";
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "tracked.txt"), "initial\n");
      await git(["add", "tracked.txt"]);
      await git(["commit", "-qm", "initial"]);

      const before1 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      // Turn 1's after-snapshot has not run: its lease is still checked out.
      const before2 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before2.snapshotIndexLease?.directory).toBeDefined();
      expect(before2.snapshotIndexLease?.directory).not.toBe(before1.snapshotIndexLease?.directory);

      const after1 = completedCheckpoint(
        await finishAfterTurn(snap, before1, null, null, defaultPool),
      );
      const after2 = completedCheckpoint(
        await finishAfterTurn(snap, before2, null, null, defaultPool),
      );

      // One lease is pooled, the surplus deleted; the pooled one is reused.
      const before3 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before3.snapshotIndexLease?.directory).toBe(before1.snapshotIndexLease?.directory);
      await expect(stat(before2.snapshotIndexLease!.directory)).rejects.toThrow();

      await releasePendingCheckpoint(snap, before3, defaultPool);
      await releaseCheckpoint(snap, after1);
      await releaseCheckpoint(snap, after2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "matches fresh snapshots across regular-file and symlink transitions",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      try {
        await initializeBranch(git, cwd);
        await writeFile(join(cwd, "target.txt"), "target\n");
        await writeFile(join(cwd, "node"), "regular\n");
        await git(["add", "."]);
        await git(["commit", "-qm", "type transition fixture"]);

        const regularBefore = pendingCheckpoint(
          await prepareBeforeTurn(snap, "regular-before", defaultPool),
        );
        await rm(join(cwd, "node"));
        await symlink("target.txt", join(cwd, "node"));
        const symlinkAfter = completedCheckpoint(
          await finishAfterTurn(snap, regularBefore, null, null, defaultPool),
        );
        const symlinkFresh = pendingCheckpoint(
          await prepareBeforeTurn(snap, "symlink-fresh-ground-truth", defaultPool),
        );
        expect(await text(snap, ["rev-parse", `${symlinkAfter.afterHash}^{tree}`])).toBe(
          await text(snap, ["rev-parse", `${symlinkFresh.beforeHash}^{tree}`]),
        );

        await rm(join(cwd, "node"));
        await writeFile(join(cwd, "node"), "regular again\n");
        const regularAfter = completedCheckpoint(
          await finishAfterTurn(snap, symlinkFresh, null, null, defaultPool),
        );
        const regularFresh = pendingCheckpoint(
          await prepareBeforeTurn(snap, "regular-fresh-ground-truth", defaultPool),
        );
        expect(await text(snap, ["rev-parse", `${regularAfter.afterHash}^{tree}`])).toBe(
          await text(snap, ["rev-parse", `${regularFresh.beforeHash}^{tree}`]),
        );

        await releasePendingCheckpoint(snap, regularFresh, defaultPool);
        await releaseCheckpoint(snap, symlinkAfter);
        await releaseCheckpoint(snap, regularAfter);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves literal and non-UTF-8 paths while normalizing the retained index",
    async () => {
      const { cwd, git, snap } = await makeRepo();
      try {
        await initializeBranch(git, cwd);
        await writeFile(join(cwd, ":(top)-literal\tline\n.txt"), "literal path\n");
        // APFS rejects non-UTF-8 names (EILSEQ), so macOS can't hold such a path.
        if (process.platform !== "darwin") {
          const nonUtf8Path = Buffer.concat([
            Buffer.from(cwd),
            Buffer.from(sep),
            Buffer.from([0x6e, 0x6f, 0x6e, 0x2d, 0x75, 0x74, 0x66, 0x38, 0x2d, 0x80]),
          ]);
          await writeFile(nonUtf8Path, "raw path\n");
        }

        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "raw-paths", defaultPool));
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );
        const fresh = pendingCheckpoint(
          await prepareBeforeTurn(snap, "raw-paths-fresh", defaultPool),
        );

        expect(await text(snap, ["rev-parse", `${after.afterHash}^{tree}`])).toBe(
          await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
        );
        await releasePendingCheckpoint(snap, fresh, defaultPool);
        await releaseCheckpoint(snap, after);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("preserves pre-existing changes outside a subdirectory session across undo and redo", async () => {
    const { cwd, git, snap } = await makeRepo();
    const nested = join(cwd, "nested");
    const env = await snapshotEnv(cwd);
    const nestedGit = gitRunner(nested, env);
    try {
      await initializeBranch(git, cwd);
      await mkdir(nested);
      await writeFile(join(cwd, "outside-modified.txt"), "outside base\n");
      await writeFile(join(cwd, "outside-deleted.txt"), "outside deleted\n");
      await writeFile(join(nested, "inside.txt"), "inside base\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "nested checkpoint fixtures"]);

      await writeFile(join(cwd, "outside-modified.txt"), "outside modified before\n");
      await rm(join(cwd, "outside-deleted.txt"));
      await writeFile(join(cwd, "outside-untracked.txt"), "outside untracked before\n");

      const beforeStatus = await text(git, ["status", "--porcelain=v2"]);
      expect(beforeStatus).toContain("outside-modified.txt");
      expect(beforeStatus).toContain("outside-deleted.txt");
      expect(beforeStatus).toContain("outside-untracked.txt");
      const beforeIndex = await indexState(git, cwd);
      const head = await text(git, ["rev-parse", "HEAD"]);
      const refs = await branchRefs(git);

      const before = pendingCheckpoint(
        await prepareBeforeTurn(nestedGit, "subdirectory-scope", defaultPool),
      );
      expect(before).not.toBeNull();
      if (!before) return;
      await writeFile(join(nested, "inside.txt"), "inside after turn\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        // Worktree root relative, even for a session started in `nested/`.
        restoredFiles: ["nested/inside.txt"],
      });
      expect(await readFile(join(nested, "inside.txt"), "utf8")).toBe("inside base\n");
      expect(await readFile(join(cwd, "outside-modified.txt"), "utf8")).toBe(
        "outside modified before\n",
      );
      await expect(readFile(join(cwd, "outside-deleted.txt"))).rejects.toThrow();
      expect(await readFile(join(cwd, "outside-untracked.txt"), "utf8")).toBe(
        "outside untracked before\n",
      );
      expect(await text(git, ["rev-parse", "HEAD"])).toBe(head);
      expect(await branchRefs(git)).toBe(refs);
      expect(await readFile(await indexPath(git, cwd))).toEqual(beforeIndex.raw);

      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["nested/inside.txt"],
      });
      expect(await readFile(join(nested, "inside.txt"), "utf8")).toBe("inside after turn\n");
      expect(await readFile(join(cwd, "outside-modified.txt"), "utf8")).toBe(
        "outside modified before\n",
      );
      await expect(readFile(join(cwd, "outside-deleted.txt"))).rejects.toThrow();
      expect(await readFile(join(cwd, "outside-untracked.txt"), "utf8")).toBe(
        "outside untracked before\n",
      );
      expect(await text(git, ["rev-parse", "HEAD"])).toBe(head);
      expect(await branchRefs(git)).toBe(refs);
      expect(await readFile(await indexPath(git, cwd))).toEqual(beforeIndex.raw);
      expect(await text(git, ["status", "--porcelain=v2"])).toContain("nested/inside.txt");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("creates the same snapshot tree regardless of runner cwd", async () => {
    const { cwd, git, snap } = await makeRepo();
    const nested = join(cwd, "nested");
    const env = await snapshotEnv(cwd);
    const nestedGit = gitRunner(nested, env);
    try {
      await initializeBranch(git, cwd);
      await mkdir(nested);
      await writeFile(join(cwd, "root.txt"), "root\n");
      await writeFile(join(nested, "inside.txt"), "inside\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "tree equivalence fixtures"]);

      const rootCheckpoint = pendingCheckpoint(
        await prepareBeforeTurn(snap, "root-tree", defaultPool),
      );
      expect(rootCheckpoint).not.toBeNull();
      if (!rootCheckpoint) return;
      const nestedCheckpoint = pendingCheckpoint(
        await prepareBeforeTurn(nestedGit, "nested-tree", defaultPool),
      );

      expect(await text(snap, ["rev-parse", `${rootCheckpoint.beforeHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${nestedCheckpoint.beforeHash}^{tree}`]),
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps symbolic HEAD and both branch tips unchanged across a branch switch", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "branch-switch", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;
      await git(["switch", "-c", "B"]);
      const branchATip = await text(git, ["rev-parse", "A"]);
      const branchBTip = await text(git, ["rev-parse", "B"]);
      const refsAfterSwitch = await branchRefs(git);
      await writeFile(join(cwd, "tracked.txt"), "branch B after\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;

      expect(await text(git, ["symbolic-ref", "--short", "HEAD"])).toBe("B");
      expect(await text(git, ["rev-parse", "A"])).toBe(branchATip);
      expect(await text(git, ["rev-parse", "B"])).toBe(branchBTip);
      expect(await branchRefs(git)).toBe(refsAfterSwitch);
      expect(refsAfterSwitch).not.toContain(after.beforeHash);

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      await git(["switch", "A"]);
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await text(git, ["symbolic-ref", "--short", "HEAD"])).toBe("A");
      expect(await branchRefs(git)).toBe(refsAfterSwitch);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("falls back to a fresh index when the HEAD tree changes during the turn", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, "head-tree-change", defaultPool),
      );
      await writeFile(join(cwd, "committed.txt"), "committed during turn\n");
      await git(["add", "committed.txt"]);
      await git(["commit", "-qm", "move HEAD tree"]);
      await writeFile(join(cwd, "tracked.txt"), "uncommitted after HEAD move\n");

      const commands: string[][] = [];
      const gitWrapper = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          commands.push(args);
          return snap(args, options);
        },
        { cwd, env: snap.env },
      ) satisfies GitRunner;
      const after = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before, null, null, defaultPool),
      );

      expect(commands.some((args) => args.includes("read-tree"))).toBe(true);
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "head-change-fresh", defaultPool),
      );
      expect(await text(snap, ["rev-parse", `${after.afterHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );
      await releasePendingCheckpoint(snap, fresh, defaultPool);
      await releaseCheckpoint(snap, after);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("seeds a fresh index from the repository's index without missing worktree content", async () => {
    const { cwd, git, snap } = await makeRepo();
    const blob = (hash: string, path: string) => text(snap, ["cat-file", "-p", `${hash}:${path}`]);
    try {
      await initializeBranch(git, cwd);
      for (const name of ["racy.txt", "skip.txt", "assume.txt"]) {
        await writeFile(join(cwd, name), "r1\n");
      }
      await git(["add", "."]);
      await git(["commit", "-qm", "seed"]);

      // Racy clean: racy.txt's recorded mtime equals the index's own (same
      // tick), then its content changes keeping size and mtime. Only git's
      // racy check sees that, and only while the seed copy's mtime is not later.
      const racy = join(cwd, "racy.txt");
      const tick = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
      await utimes(racy, tick, tick);
      await git(["update-index", "-q", "--refresh"]);
      await utimes(await indexPath(git, cwd), tick, tick);
      await writeFile(racy, "R9\n");
      await utimes(racy, tick, tick);
      const first = pendingCheckpoint(await prepareBeforeTurn(snap, "seed-racy", defaultPool));
      expect(await blob(first.beforeHash, "racy.txt")).toBe("R9");

      // `add -A` skips flagged entries, so their worktree edits must still land.
      await writeFile(join(cwd, "skip.txt"), "skip local\n");
      await git(["update-index", "--skip-worktree", "skip.txt"]);
      await writeFile(join(cwd, "assume.txt"), "assume local\n");
      await git(["update-index", "--assume-unchanged", "assume.txt"]);
      const second = pendingCheckpoint(await prepareBeforeTurn(snap, "seed-flagged", defaultPool));
      expect(await blob(second.beforeHash, "skip.txt")).toBe("skip local");
      expect(await blob(second.beforeHash, "assume.txt")).toBe("assume local");

      await releasePendingCheckpoint(snap, first, defaultPool);
      await releasePendingCheckpoint(snap, second, defaultPool);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("seeds from the repository's index when its listing arrives in pieces", async () => {
    const { cwd, git } = await makeRepo();
    const real = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
    const commands: string[][] = [];
    // Real streamed ls-files output, handed on in 7-character pieces.
    const snap: GitRunner = Object.assign(
      (args: string[], options?: GitRunOptions) => {
        commands.push(args);
        const onStdout = options?.onStdout;
        if (!onStdout) return real(args, options);
        return real(args, {
          ...options,
          onStdout: (chunk) => {
            for (let at = 0; at < chunk.length; at += 7) onStdout(chunk.slice(at, at + 7));
          },
        });
      },
      { cwd, env: real.env },
    );
    const blob = (hash: string, path: string) => text(snap, ["cat-file", "-p", `${hash}:${path}`]);
    const fellBack = () =>
      commands.some(
        (args) =>
          args.includes("read-tree") && !args.includes("--reset") && !args.includes("--empty"),
      );
    try {
      await initializeBranch(git, cwd);
      for (const name of ["skip.txt", "assume.txt"]) await writeFile(join(cwd, name), "r1\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "seed"]);

      const clean = pendingCheckpoint(await prepareBeforeTurn(snap, "seed-chunked", defaultPool));
      expect(fellBack()).toBe(false);

      await writeFile(join(cwd, "skip.txt"), "skip local\n");
      await git(["update-index", "--skip-worktree", "skip.txt"]);
      await writeFile(join(cwd, "assume.txt"), "assume local\n");
      await git(["update-index", "--assume-unchanged", "assume.txt"]);
      const flagged = pendingCheckpoint(
        await prepareBeforeTurn(snap, "seed-chunked-flagged", defaultPool),
      );
      expect(fellBack()).toBe(true);
      expect(await blob(flagged.beforeHash, "skip.txt")).toBe("skip local");
      expect(await blob(flagged.beforeHash, "assume.txt")).toBe("assume local");

      await releasePendingCheckpoint(snap, clean, defaultPool);
      await releasePendingCheckpoint(snap, flagged, defaultPool);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("never writes a split index's shared part into the repository's git dir", async () => {
    const { cwd, git, snap } = await makeRepo();
    const sessionId = "split-index";
    const sharedIndexes = async () =>
      (await readdir(join(cwd, ".git"))).filter((name) => name.startsWith("sharedindex.")).sort();
    const tree = (hash: string) => text(snap, ["rev-parse", `${hash}^{tree}`]);
    const commands: string[][] = [];
    const recording = Object.assign(
      async (args: string[], options?: Parameters<GitRunner>[1]) => {
        commands.push(args);
        return snap(args, options);
      },
      { cwd, env: snap.env },
    ) satisfies GitRunner;
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "gone.txt"), "deleted during turn\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "gone"]);
      await git(["config", "core.splitIndex", "true"]);
      await git(["update-index", "--split-index"]);
      const shared = await sharedIndexes();
      expect(shared).toHaveLength(1);

      const before = pendingCheckpoint(await prepareBeforeTurn(recording, sessionId, defaultPool));
      await rm(join(cwd, "gone.txt"));
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      const after = completedCheckpoint(
        await finishAfterTurn(recording, before, null, null, defaultPool),
      );
      // The reused index lacks HEAD's gone.txt, so normalization runs
      // `--literal-pathspecs reset` on it.
      const next = pendingCheckpoint(await prepareBeforeTurn(recording, sessionId, defaultPool));
      expect(commands.some((args) => args.includes("reset"))).toBe(true);
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "split-index-fresh", defaultPool),
      );
      expect(await tree(next.beforeHash)).toBe(await tree(fresh.beforeHash));
      expect(await tree(after.afterHash)).toBe(await tree(fresh.beforeHash));

      expect(await applyCheckpoint(recording, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await readFile(join(cwd, "gone.txt"), "utf8")).toBe("deleted during turn\n");
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("base\n");
      expect(await sharedIndexes()).toEqual(shared);

      await releasePendingCheckpoint(snap, next, defaultPool);
      await releasePendingCheckpoint(snap, fresh, defaultPool);
      await releaseCheckpoint(snap, after);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId, "split-index-fresh"]);
    }
  });

  it("does not mutate a mixed real index during capture, restoration, or cleanup", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "staged.txt"), "base\n");
      await writeFile(join(cwd, "unstaged.txt"), "base\n");
      await writeFile(join(cwd, "mixed.txt"), "base\n");
      await writeFile(join(cwd, "deleted.txt"), "base\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "index fixtures"]);
      await writeFile(join(cwd, "staged.txt"), "staged\n");
      await git(["add", "staged.txt"]);
      await writeFile(join(cwd, "unstaged.txt"), "unstaged\n");
      await writeFile(join(cwd, "mixed.txt"), "staged mixed\n");
      await git(["add", "mixed.txt"]);
      await writeFile(join(cwd, "mixed.txt"), "unstaged mixed\n");
      await git(["rm", "-q", "deleted.txt"]);
      await writeFile(join(cwd, "intent-to-add.txt"), "ita\n");
      await git(["add", "-N", "intent-to-add.txt"]);
      await writeFile(join(cwd, "untracked.txt"), "untracked\n");

      const saved = await indexState(git, cwd);
      const beforeStatus = await text(git, ["status", "--porcelain=v2"]);
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, "index-preservation", defaultPool),
      );
      expect(before).not.toBeNull();
      if (!before) return;
      expect(await indexState(git, cwd)).toEqual(saved);
      expect(await text(git, ["status", "--porcelain=v2"])).toBe(beforeStatus);

      await writeFile(join(cwd, "staged.txt"), "after turn\n");
      await writeFile(join(cwd, "after-only.txt"), "after only\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;
      expect(await indexState(git, cwd)).toEqual(saved);
      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["after-only.txt", "staged.txt"],
      });
      expect(await indexState(git, cwd)).toEqual(saved);
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["after-only.txt", "staged.txt"],
      });
      expect(await indexState(git, cwd)).toEqual(saved);
      expect(await releaseCheckpoint(snap, after)).toBe(true);
      expect(await indexState(git, cwd)).toEqual(saved);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("changes only private refs through the complete checkpoint lifecycle", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const refs = await branchRefs(git);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "ref-invariant", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;
      expect(await branchRefs(git)).toBe(refs);
      await writeFile(join(cwd, "tracked.txt"), "changed\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;
      expect(await branchRefs(git)).toBe(refs);
      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await branchRefs(git)).toBe(refs);
      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await branchRefs(git)).toBe(refs);
      expect(await releaseCheckpoint(snap, after)).toBe(true);
      expect(await branchRefs(git)).toBe(refs);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores additions, deletions, rename-as-delete/add, binary data, and Unicode names", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "old name.txt"), "old\n");
      await writeFile(join(cwd, "delete me.txt"), "delete\n");
      await writeFile(join(cwd, "binary.bin"), Buffer.from([0, 1, 2, 3]));
      await writeFile(join(cwd, "executable.sh"), "#!/bin/sh\n");
      let symlinkSupported = false;
      try {
        await symlink("old name.txt", join(cwd, "link to old.txt"));
        symlinkSupported = true;
      } catch {
        // Windows may deny symlink creation without developer mode.
      }
      await git(["add", "."]);
      await git(["update-index", "--chmod=+x", "executable.sh"]);
      await git(["commit", "-qm", "matrix fixtures"]);
      const symlinkMode = (await text(git, ["ls-files", "-s", "link to old.txt"])).startsWith(
        "120000 ",
      );
      const symlinkConfig = await git(["config", "--get", "core.symlinks"]);
      symlinkSupported =
        symlinkMode && symlinkConfig.code === 0 && symlinkConfig.stdout.trim() === "true";
      await writeFile(join(cwd, "before-only.txt"), "before only\n");
      const executableBefore = (await stat(join(cwd, "executable.sh"))).mode & 0o111;
      const before = pendingCheckpoint(
        await prepareBeforeTurn(snap, "restoration-matrix", defaultPool),
      );
      expect(before).not.toBeNull();
      if (!before) return;
      await rm(join(cwd, "old name.txt"));
      await rm(join(cwd, "delete me.txt"));
      await writeFile(join(cwd, "new name.txt"), "renamed\n");
      await writeFile(join(cwd, "binary.bin"), Buffer.from([255, 254, 253, 252]));
      await chmod(join(cwd, "executable.sh"), 0o644);
      if (symlinkSupported) {
        await rm(join(cwd, "link to old.txt"));
        await writeFile(join(cwd, "link to old.txt"), "regular file\n");
      }
      await writeFile(join(cwd, "after-only Ω.txt"), "after only\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;

      // `executable.sh` and `link to old.txt` join these where the platform
      // records modes and symlinks.
      const restoredFiles = [
        "after-only Ω.txt",
        "binary.bin",
        "delete me.txt",
        "new name.txt",
        "old name.txt",
      ];
      const undone = await applyCheckpoint(snap, after.afterHash, after.beforeHash);
      expect(undone).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: expect.arrayContaining(restoredFiles),
      });
      expect(undone.status === "applied" && undone.restoredFiles).not.toContain("before-only.txt");
      expect(await readFile(join(cwd, "old name.txt"), "utf8")).toBe("old\n");
      expect(await readFile(join(cwd, "delete me.txt"), "utf8")).toBe("delete\n");
      await expect(readFile(join(cwd, "new name.txt"))).rejects.toThrow();
      expect(await readFile(join(cwd, "binary.bin"))).toEqual(Buffer.from([0, 1, 2, 3]));
      expect(await readFile(join(cwd, "before-only.txt"), "utf8")).toBe("before only\n");
      await expect(readFile(join(cwd, "after-only Ω.txt"))).rejects.toThrow();
      if (executableBefore) {
        expect((await stat(join(cwd, "executable.sh"))).mode & 0o111).toBe(executableBefore);
      }
      if (symlinkSupported) {
        expect((await lstat(join(cwd, "link to old.txt"))).isSymbolicLink()).toBe(true);
        expect(await readlink(join(cwd, "link to old.txt"))).toBe("old name.txt");
      }

      expect(await applyCheckpoint(snap, after.beforeHash, after.afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: expect.arrayContaining(restoredFiles),
      });
      expect(await readFile(join(cwd, "new name.txt"), "utf8")).toBe("renamed\n");
      expect(await readFile(join(cwd, "binary.bin"))).toEqual(Buffer.from([255, 254, 253, 252]));
      await expect(readFile(join(cwd, "old name.txt"))).rejects.toThrow();
      await expect(readFile(join(cwd, "delete me.txt"))).rejects.toThrow();
      expect(await readFile(join(cwd, "after-only Ω.txt"), "utf8")).toBe("after only\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fails safely on a conflicting reverse patch and leaves navigation unchanged", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "conflict", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(after).not.toBeNull();
      if (!after) return;
      const checkpoint = after;
      await writeFile(join(cwd, "tracked.txt"), "manual conflict\n");
      const savedContent = await readFile(join(cwd, "tracked.txt"));
      const savedIndex = await indexState(git, cwd);
      const savedRefs = await branchRefs(git);
      const navigationPort: NavigationPort = {
        getLeafId: () => "leaf",
        getBranch: () => [],
        getEntry: () => undefined,
        navigateTree: async () => ({ cancelled: false }),
      };
      const navigation = new SessionNavigation(navigationPort, () => snap);
      await navigation.recordTurnEnd(checkpoint);

      expect(await navigation.undo()).toEqual({
        status: "git_failed",
        failure: "conflict",
        conflictedFiles: ["tracked.txt"],
      });
      expect(await readFile(join(cwd, "tracked.txt"))).toEqual(savedContent);
      expect(await indexState(git, cwd)).toEqual(savedIndex);
      expect(await branchRefs(git)).toBe(savedRefs);
      expect((await navigation.undo()).status).toBe("git_failed");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps active checkpoints reachable after reflog expiry and aggressive GC", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "tracked.txt"), "before\n");
      await writeFile(join(cwd, "deleted.txt"), "remove\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "setup"]);
      await git(["reset", "--mixed", "HEAD^"]);
      await writeFile(join(cwd, "untracked.txt"), "before-only\n");

      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "gc", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      await writeFile(join(cwd, "untracked.txt"), "after-only\n");
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(checkpoint).not.toBeNull();
      if (!checkpoint) return;
      await text(git, ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"]);
      await text(git, ["gc", "--prune=now"]);
      // Every object, not just the commits: the before-snapshot's tracked.txt
      // and deleted.txt blobs were only reachable from the reset commit.
      for (const hash of [checkpoint.beforeHash, checkpoint.afterHash]) {
        expect(await text(snap, ["rev-list", "--objects", "--missing=print", hash])).not.toMatch(
          /^\?/m,
        );
      }
      expect(await releaseCheckpoint(git, checkpoint)).toBe(true);
      const storeRunner = gitRunner(cwd, storeEnv(checkpoint.repository));
      await text(storeRunner, [
        "reflog",
        "expire",
        "--expire=now",
        "--expire-unreachable=now",
        "--all",
      ]);
      await text(storeRunner, ["gc", "--prune=now"]);
      expect((await snap(["cat-file", "-e", `${checkpoint.beforeHash}^{commit}`])).code).not.toBe(
        0,
      );
      expect((await snap(["cat-file", "-e", `${checkpoint.afterHash}^{commit}`])).code).not.toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  it("isolates a changed private ref without blocking valid cleanup", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "batch", defaultPool));
      expect(before).not.toBeNull();
      if (!before) return;
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      expect(checkpoint).not.toBeNull();
      if (!checkpoint) return;
      await git(["update-ref", "refs/keep", "HEAD"]);
      const storeRunner = gitRunner(cwd, storeEnv(checkpoint.repository));
      await storeRunner(["update-ref", checkpoint.afterRef, checkpoint.beforeHash]);

      const released = await releaseRefs(
        () => git,
        [
          {
            repository: checkpoint.repository,
            ref: checkpoint.beforeRef,
            expectedHash: checkpoint.beforeHash,
          },
          {
            repository: checkpoint.repository,
            ref: checkpoint.afterRef,
            expectedHash: checkpoint.afterHash,
          },
        ],
      );

      expect(released).toBe(false);
      expect((await storeRunner(["show-ref", "--verify", checkpoint.beforeRef])).code).not.toBe(0);
      expect((await storeRunner(["rev-parse", checkpoint.afterRef])).stdout.trim()).toBe(
        checkpoint.beforeHash,
      );
      expect((await git(["rev-parse", "refs/keep"])).stdout.trim()).toBe(
        (await git(["rev-parse", "HEAD"])).stdout.trim(),
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  it("supports full checkpoints in an unborn repository", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await writeFile(join(cwd, "before.txt"), "before\n");
      const prepared = await prepareBeforeTurn(snap, "unborn", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      expect(prepared.checkpoint.snapshotIndexLease).toBeDefined();

      await rm(join(cwd, "before.txt"));
      await writeFile(join(cwd, "after.txt"), "after\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, "u1", "a1", defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;

      expect(
        await applyCheckpoint(snap, finished.checkpoint.afterHash, finished.checkpoint.beforeHash),
      ).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["after.txt", "before.txt"],
      });
      await expect(readFile(join(cwd, "before.txt"), "utf8")).resolves.toBe("before\n");
      await expect(readFile(join(cwd, "after.txt"))).rejects.toThrow();

      expect(
        await applyCheckpoint(snap, finished.checkpoint.beforeHash, finished.checkpoint.afterHash),
      ).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["after.txt", "before.txt"],
      });
      await expect(readFile(join(cwd, "after.txt"), "utf8")).resolves.toBe("after\n");
      expect((await git(["rev-parse", "HEAD"])).code).not.toBe(0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices(["unborn"]);
    }
  });

  it("reuses and normalizes the alternate index in an unborn repository", async () => {
    const { cwd, snap } = await makeRepo();
    const sessionId = "unborn-reuse";
    try {
      await writeFile(join(cwd, "tracked.txt"), "initial\n");
      await writeFile(join(cwd, "candidate.txt"), "untracked before ignore\n");
      const before1 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      const leaseDirectory = before1.snapshotIndexLease?.directory;
      expect(leaseDirectory).toBeDefined();
      if (!leaseDirectory) return;
      const after1 = completedCheckpoint(
        await finishAfterTurn(snap, before1, null, null, defaultPool),
      );

      await writeFile(join(cwd, ".gitignore"), "candidate.txt\n");
      await writeFile(join(cwd, "tracked.txt"), "mutated between turns\n");
      const before2 = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      expect(before2.snapshotIndexLease?.directory).toBe(leaseDirectory);
      const after2 = completedCheckpoint(
        await finishAfterTurn(snap, before2, null, null, defaultPool),
      );

      const names = await text(snap, ["ls-tree", "-r", "--name-only", after2.afterHash]);
      expect(names).not.toContain("candidate.txt");
      expect(await text(snap, ["show", `${after2.afterHash}:tracked.txt`])).toBe(
        "mutated between turns",
      );

      await releaseCheckpoint(snap, after1);
      await releaseCheckpoint(snap, after2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it("keeps files created mid-session in the unborn index instead of resetting them", async () => {
    const { cwd, snap } = await makeRepo();
    const sessionId = "unborn-midsession";
    const commands: string[][] = [];
    const gitWrapper = Object.assign(
      async (args: string[], options?: Parameters<GitRunner>[1]) => {
        commands.push(args);
        return snap(args, options);
      },
      { cwd, env: snap.env },
    ) satisfies GitRunner;
    try {
      // Seed the lease against an empty workspace: its baseline tree is empty,
      // so every later file is "added" relative to it.
      const before1 = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, sessionId, defaultPool),
      );
      await writeFile(join(cwd, "created.txt"), "created during turn 1\n");
      await writeFile(join(cwd, "ignored-later.txt"), "created during turn 1\n");
      const after1 = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before1, null, null, defaultPool),
      );

      commands.length = 0;
      const before2 = pendingCheckpoint(
        await prepareBeforeTurn(gitWrapper, sessionId, defaultPool),
      );
      expect(commands.some((args) => args.includes("reset"))).toBe(false);
      expect(await text(snap, ["show", `${before2.beforeHash}:created.txt`])).toBe(
        "created during turn 1",
      );

      // A mid-session file that becomes ignored must still leave the tree.
      await writeFile(join(cwd, ".gitignore"), "ignored-later.txt\n");
      const after2 = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before2, null, null, defaultPool),
      );
      const fresh = pendingCheckpoint(
        await prepareBeforeTurn(snap, "unborn-ground-truth", defaultPool),
      );
      expect(await text(snap, ["rev-parse", `${after2.afterHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );
      const names = await text(snap, ["ls-tree", "-r", "--name-only", after2.afterHash]);
      expect(names).toContain("created.txt");
      expect(names).not.toContain("ignored-later.txt");

      await releasePendingCheckpoint(snap, fresh, defaultPool);
      await releaseCheckpoint(snap, after1);
      await releaseCheckpoint(snap, after2);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId, "unborn-ground-truth"]);
    }
  });

  it("checks only entries added since the last reused unborn snapshot until an ignore source changes", async () => {
    const { cwd, git, snap } = await makeRepo();
    const excludesFile = join(cwd, "..", `${cwd.slice(cwd.lastIndexOf(sep) + 1)}-excludes`);
    const sessionId = "unborn-incremental-prune";
    const freshIds: string[] = [];
    const commands: string[][] = [];
    const gitWrapper = Object.assign(
      async (args: string[], options?: Parameters<GitRunner>[1]) => {
        commands.push(args);
        return snap(args, options);
      },
      { cwd, env: snap.env },
    ) satisfies GitRunner;
    const checkpoints: GitCheckpoint[] = [];
    // Which ignore check the counted snapshots ran; "none" fails both
    // assertions, so a reworded command cannot pass silently.
    const checked = () =>
      commands.some((args) => args.includes("--cached") && args.includes("--ignored"))
        ? "whole"
        : commands.some((args) => args.includes("--name-status"))
          ? "incremental"
          : "none";
    // One turn on the reused lease (both snapshots counted); its after tree
    // must match a fresh snapshot.
    const turn = async () => {
      commands.length = 0;
      const before = pendingCheckpoint(await prepareBeforeTurn(gitWrapper, sessionId, defaultPool));
      const after = completedCheckpoint(
        await finishAfterTurn(gitWrapper, before, null, null, defaultPool),
      );
      checkpoints.push(after);
      const freshId = `${sessionId}-fresh-${freshIds.length}`;
      freshIds.push(freshId);
      const fresh = pendingCheckpoint(await prepareBeforeTurn(snap, freshId, defaultPool));
      expect(await text(snap, ["rev-parse", `${after.afterHash}^{tree}`])).toBe(
        await text(snap, ["rev-parse", `${fresh.beforeHash}^{tree}`]),
      );
      await releasePendingCheckpoint(snap, fresh, defaultPool);
      return (await text(snap, ["ls-tree", "-r", "-z", "--name-only", after.afterHash])).split(
        "\0",
      );
    };
    try {
      await mkdir(join(cwd, "dir"));
      await mkdir(join(cwd, "sub"));
      for (const path of ["keep.txt", "dir/a.txt", "x.tmp", "y.bak", "sub/c.txt", "sub/d.txt"]) {
        await writeFile(join(cwd, path), `${path}\n`);
      }
      // Seeds the lease; the first reused snapshot checks the whole index.
      await turn();
      expect(checked()).toBe("whole");
      expect(await turn()).toContain("dir/a.txt");
      expect(checked()).toBe("incremental");

      // A tracked .gitignore changes: the whole index is checked once.
      await writeFile(join(cwd, ".gitignore"), "dir/\n");
      expect(await turn()).not.toContain("dir/a.txt");
      expect(checked()).toBe("whole");
      // The seed's dir/a.txt is restored by normalization each time and is
      // pruned again as an added entry.
      await writeFile(join(cwd, "added.txt"), "added\n");
      const names = await turn();
      expect(names).toContain("added.txt");
      expect(names).not.toContain("dir/a.txt");
      expect(checked()).toBe("incremental");

      await mkdir(join(cwd, ".git", "info"), { recursive: true });
      await writeFile(join(cwd, ".git", "info", "exclude"), "*.tmp\n");
      expect(await turn()).not.toContain("x.tmp");
      expect(checked()).toBe("whole");

      await writeFile(excludesFile, "*.bak\n");
      await git(["config", "core.excludesFile", excludesFile.replaceAll("\\", "/")]);
      expect(await turn()).not.toContain("y.bak");
      expect(checked()).toBe("whole");

      // A .gitignore that ignores itself never enters the index: a diff cannot
      // see it change, so it forces the whole check while it applies.
      await writeFile(join(cwd, "sub", ".gitignore"), ".gitignore\nc.txt\n");
      expect(await turn()).not.toContain("sub/c.txt");
      expect(checked()).toBe("whole");
      await writeFile(join(cwd, "sub", ".gitignore"), ".gitignore\nc.txt\nd.txt\n");
      const ignoredItself = await turn();
      expect(ignoredItself).not.toContain("sub/d.txt");
      expect(ignoredItself).not.toContain("sub/.gitignore");
      expect(checked()).toBe("whole");

      // Once it is gone, the next turn still checks the whole index (it may
      // have held negations), and the one after is incremental again.
      await rm(join(cwd, "sub", ".gitignore"));
      expect(await turn()).toContain("sub/d.txt");
      expect(checked()).toBe("whole");
      await turn();
      expect(checked()).toBe("incremental");

      // The same at the root, where the rules cover the whole tree.
      await writeFile(join(cwd, ".gitignore"), "dir/\n.gitignore\nkeep.txt\n");
      const rootIgnored = await turn();
      expect(rootIgnored).not.toContain(".gitignore");
      expect(rootIgnored).not.toContain("keep.txt");
      expect(checked()).toBe("whole");
      await writeFile(join(cwd, ".gitignore"), "dir/\n");
      expect(await turn()).toContain("keep.txt");
      expect(checked()).toBe("whole");

      // A pruned tree gone from the store falls back to the whole check
      // instead of failing the reused snapshot (a fresh one runs `read-tree`).
      const before = pendingCheckpoint(await prepareBeforeTurn(gitWrapper, sessionId, defaultPool));
      const lease = before.snapshotIndexLease!;
      lease.prunedTree = "f".repeat(lease.baseTree.length);
      commands.length = 0;
      checkpoints.push(
        completedCheckpoint(await finishAfterTurn(gitWrapper, before, null, null, defaultPool)),
      );
      expect(checked()).toBe("whole");
      expect(commands.some((args) => args.includes("read-tree"))).toBe(false);
      await turn();
      expect(checked()).toBe("incremental");
    } finally {
      for (const checkpoint of checkpoints) await releaseCheckpoint(snap, checkpoint);
      await rm(cwd, { recursive: true, force: true });
      await rm(excludesFile, { force: true });
      await releasePersistentSnapshotIndices([sessionId, ...freshIds]);
    }
  }, 120_000);

  it("creates valid empty snapshots in an unborn repository", async () => {
    const { cwd, snap } = await makeRepo();
    try {
      const prepared = await prepareBeforeTurn(snap, "empty-unborn", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      if (finished.status !== "git") return;
      expect(await text(snap, ["rev-parse", `${finished.checkpoint.beforeHash}^{tree}`])).toMatch(
        /^[0-9a-f]{40}$/,
      );
      expect(await text(snap, ["rev-parse", `${finished.checkpoint.afterHash}^{tree}`])).toMatch(
        /^[0-9a-f]{40}$/,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("returns a stable reason when the cwd is not a repository", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "omp-undo-redo-non-repo-"));
    try {
      const result = await prepareBeforeTurn(gitRunner(cwd), "non-repo", defaultPool);
      expect(result).toEqual({ status: "session_only", reason: "not_repository" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("classifies a malformed HEAD instead of treating it as unborn", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, ".git", "HEAD"), "not-a-head\n");
      expect(await prepareBeforeTurn(snap, "invalid-head", defaultPool)).toEqual({
        status: "session_only",
        reason: "invalid_head",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("classifies a branch naming a missing commit instead of treating it as unborn", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      // Same length as a real OID, so a SHA-256 repository reads it as missing, not malformed.
      const missing = "1".repeat((await text(git, ["rev-parse", "HEAD"])).length);
      await writeFile(join(cwd, ".git", "refs", "heads", "A"), `${missing}\n`);
      expect(await prepareBeforeTurn(snap, "missing-head-object", defaultPool)).toEqual({
        status: "session_only",
        reason: "invalid_head",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fails a snapshot whose branch probe times out instead of treating HEAD as unborn", async () => {
    const { cwd, snap } = await makeRepo();
    // A killed git exits 1, the same code as a ref that does not exist.
    const timedOut: GitRunner = async (args, options) =>
      args.includes("show-ref")
        ? { stdout: "", stderr: "", code: 1, error: "timeout" }
        : snap(args, options);
    timedOut.cwd = snap.cwd;
    if (snap.env) timedOut.env = snap.env;
    try {
      expect(await prepareBeforeTurn(timedOut, "unborn-probe-timeout", defaultPool)).toEqual({
        status: "session_only",
        reason: "before_snapshot_failed",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("distinguishes missing from unusable history in SessionHistoryStore.load", async () => {
    const { cwd, git } = await makeRepo();
    const repository = await gitRepository(cwd);
    const sessionId = "chk-missing-vs-unusable";
    const prompt: SessionEntryLike = {
      id: "p1",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    try {
      await initializeBranch(git, cwd);
      const { SessionHistoryStore } = await import("../../src/history/store.js");
      const { historyPath } = await import("../../src/history/layout.js");
      const store = new SessionHistoryStore(sessionId, repository, git);
      const r = reader([prompt], "p1");

      await expect(store.load(r)).resolves.toEqual({
        status: "unavailable",
        reason: "missing",
      });

      const hPath = historyPath(repository, sessionId);
      await mkdir(historyDirectory(repository), { recursive: true });
      await writeFile(hPath, "{corrupted history");
      await expect(store.load(r)).resolves.toEqual({
        status: "unavailable",
        reason: "unusable",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("never keeps a prototype-polluting session checkpoint reason", async () => {
    const { cwd, git } = await makeRepo();
    const repository = await gitRepository(cwd);
    const sessionId = "chk-proto-reason";
    const prompt: SessionEntryLike = {
      id: "p1",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    try {
      await initializeBranch(git, cwd);
      const { SessionHistoryStore } = await import("../../src/history/store.js");
      const { historyPath } = await import("../../src/history/layout.js");
      const store = new SessionHistoryStore(sessionId, repository, git);
      const hPath = historyPath(repository, sessionId);
      await mkdir(historyDirectory(repository), { recursive: true });
      await writeFile(
        hPath,
        JSON.stringify({
          schemaVersion: 3,
          sessionHash: checkpointNamespace(sessionId),
          repository,
          checkpoints: [{ kind: "session", reason: "toString", parentLeafId: "p1", leafId: "p1" }],
          currentIndex: 0,
        }),
      );
      await expect(store.load(reader([prompt], "p1"))).resolves.toEqual({
        status: "loaded",
        state: {
          checkpoints: [
            {
              kind: "session",
              reason: "resumed_checkpoint_unavailable",
              parentLeafId: "p1",
              leafId: "p1",
            },
          ],
          currentIndex: 0,
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("handles HistoryLoadResult, tombstone detection, and schema v1 rejection in SessionHistoryStore", async () => {
    const { cwd, git } = await makeRepo();
    const repository = await gitRepository(cwd);
    const sessionId = "chk-schema-session";
    const prompt: SessionEntryLike = {
      id: "p1",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    const response: SessionEntryLike = {
      id: "r1",
      parentId: "p1",
      type: "message",
      message: { role: "assistant" },
    };

    try {
      await initializeBranch(git, cwd);
      const { SessionHistoryStore } = await import("../../src/history/store.js");
      const { historyPath, tombstonePath } = await import("../../src/history/layout.js");
      const store = new SessionHistoryStore(sessionId, repository, git);
      const r = reader([prompt, response], "r1");

      // 1. Load empty -> returns status: "unavailable" with reason: "missing"
      await expect(store.load(r)).resolves.toEqual({
        status: "unavailable",
        reason: "missing",
      });

      // 2. Write a schema v1 file (1.6.4 and earlier), which is no longer read
      const hPath = historyPath(repository, sessionId);
      await mkdir(historyDirectory(repository), { recursive: true });
      await writeFile(
        hPath,
        JSON.stringify({
          schemaVersion: 1,
          sessionHash: checkpointNamespace(sessionId),
          repository,
          checkpoints: [
            {
              kind: "session",
              reason: "resumed_checkpoint_unavailable",
              parentLeafId: "p1",
              leafId: "r1",
            },
          ],
          currentIndex: 0,
        }),
      );

      // 3. Load reports it unusable without freezing the store: the next save replaces it
      await expect(store.load(r)).resolves.toEqual({ status: "unavailable", reason: "unusable" });
      await store.save({
        checkpoints: [
          {
            kind: "session",
            reason: "resumed_checkpoint_unavailable",
            parentLeafId: "p1",
            leafId: "r1",
          },
        ],
        currentIndex: 0,
      });
      const replaced = JSON.parse(await readFile(hPath, "utf8"));
      expect(replaced.schemaVersion).toBe(3);
      expect(typeof replaced.lastAccessedAt).toBe("string");

      // 4. Tombstone detection -> load() returns status: "expired"
      await writeFile(
        tombstonePath(repository, sessionId),
        JSON.stringify({
          expired: true,
          sessionHash: checkpointNamespace(sessionId),
          expiredAt: new Date().toISOString(),
          reason: "age",
        }),
      );

      await expect(store.load(r)).resolves.toEqual({ status: "expired" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("loads multi-turn Git session history when active leaf is at undone prompt boundary", async () => {
    const { cwd, git } = await makeRepo();
    const repository = await gitRepository(cwd);
    const sessionId = "chk-multi-undo-session";
    const sessionHash = checkpointNamespace(sessionId);

    const p1: SessionEntryLike = {
      id: "p1",
      parentId: null,
      type: "message",
      message: { role: "user" },
    };
    const r1: SessionEntryLike = {
      id: "r1",
      parentId: "p1",
      type: "message",
      message: { role: "assistant" },
    };
    const p2: SessionEntryLike = {
      id: "p2",
      parentId: "r1",
      type: "message",
      message: { role: "user" },
    };
    const r2: SessionEntryLike = {
      id: "r2",
      parentId: "p2",
      type: "message",
      message: { role: "assistant" },
    };

    try {
      await initializeBranch(git, cwd);
      const { SessionHistoryStore } = await import("../../src/history/store.js");
      const store = new SessionHistoryStore(sessionId, repository, git);

      // Create valid refs for two checkpoints
      const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
      const refPrefix = `refs/omp-undo-redo/history/${sessionHash}/`;
      const storeRunner = gitRunner(cwd, storeEnv(repository));
      await storeRunner(["update-ref", `${refPrefix}c1/before`, head]);
      await storeRunner(["update-ref", `${refPrefix}c1/after`, head]);
      await storeRunner(["update-ref", `${refPrefix}c2/before`, head]);
      await storeRunner(["update-ref", `${refPrefix}c2/after`, head]);

      const c1: TurnCheckpoint = {
        kind: "git",
        repository,
        beforeRef: `${refPrefix}c1/before`,
        beforeHash: head,
        afterRef: `${refPrefix}c1/after`,
        afterHash: head,
        parentLeafId: "p1",
        leafId: "r1",
      };
      const c2: TurnCheckpoint = {
        kind: "git",
        repository,
        beforeRef: `${refPrefix}c2/before`,
        beforeHash: head,
        afterRef: `${refPrefix}c2/after`,
        afterHash: head,
        parentLeafId: "p2",
        leafId: "r2",
      };

      // State saved after undoing Turn 2 (currentIndex = 0, sitting at p2)
      await store.save({
        checkpoints: [c1, c2],
        currentIndex: 0,
      });

      // Reader is sitting at p2 (undone prompt)
      const multiReader: SessionReader = {
        getLeafId: () => "p2",
        getBranch: () => [p1, r1, p2],
        getEntry: (id) => [p1, r1, p2, r2].find((e) => e.id === id),
      };

      const loaded = await store.load(multiReader);
      expect(loaded).toEqual({
        status: "loaded",
        state: {
          checkpoints: [c1, c2],
          currentIndex: 0,
        },
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores files despite hostile local diff and apply configuration", async () => {
    // Regression: the restore patch inherited the user's presentation config,
    // so `diff.noprefix` (a common dotfile setting) or `diff.external` made
    // every `git apply --check` fail and every /undo report "Worktree
    // changed; nothing was undone" — file restoration was dead per-machine.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      for (const [key, value] of [
        ["diff.noprefix", "true"],
        ["diff.external", "echo"],
        ["diff.context", "0"],
        ["diff.relative", "true"],
        ["diff.submodule", "log"],
        ["diff.autoRefreshIndex", "false"],
        ["color.diff", "always"],
        ["apply.whitespace", "error"],
      ]) {
        expect((await git(["config", key, value])).code).toBe(0);
      }
      const prepared = await prepareBeforeTurn(snap, "hostile-config-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      // Trailing whitespace so `apply.whitespace=error` would also reject.
      await writeFile(join(cwd, "tracked.txt"), "turn   \n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { beforeHash, afterHash } = finished.checkpoint;

      expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("base\n");
      expect(await applyCheckpoint(snap, beforeHash, afterHash)).toEqual({
        status: "applied",
        nestedRepositories: [],
        unreadableFiles: [],
        restoredFiles: ["tracked.txt"],
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn   \n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores files despite an inherited GIT_DIFF_OPTS", async () => {
    // Regression: git lets it override `-U3`, and refuses to apply the hunks
    // without context that `--unified=0` makes.
    const { cwd, git, snap } = await makeRepo();
    // The production runner: it owns what an inherited environment reaches git.
    const restoring = createGitRunner(cwd, { env: snap.env });
    const lines = (middle: string) => `one\ntwo\n${middle}\nfour\nfive\n`;
    try {
      await writeFile(join(cwd, "tracked.txt"), lines("three"));
      await git(["add", "."]);
      await git(["commit", "-qm", "base"]);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "diff-opts", defaultPool));
      await writeFile(join(cwd, "tracked.txt"), lines("turn"));
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      vi.stubEnv("GIT_DIFF_OPTS", "--unified=0");
      expect(await applyCheckpoint(restoring, after.afterHash, after.beforeHash)).toMatchObject({
        status: "applied",
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe(lines("three"));
    } finally {
      vi.unstubAllEnvs();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reports a conflict instead of overwriting a re-indent under apply.ignoreWhitespace", async () => {
    // Regression: `apply.ignoreWhitespace=change` let the restore patch match
    // a line the user re-indented after the turn, and undo wrote the old
    // indentation back over it — a silent behavior change in Python or YAML.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "code.py"), "def f():\n    a = 1\n    return a\n");
      await git(["add", "code.py"]);
      await git(["commit", "-qm", "code"]);
      expect((await git(["config", "apply.ignoreWhitespace", "change"])).code).toBe(0);
      const prepared = await prepareBeforeTurn(snap, "ignore-ws-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "code.py"), "def f():\n    a = 2\n    return a\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { beforeHash, afterHash } = finished.checkpoint;

      // The user re-indents the turn's lines after the turn.
      const reindented = "def f():\n\ta = 2\n\treturn a\n";
      await writeFile(join(cwd, "code.py"), reindented);
      expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual({
        status: "conflict",
        conflictedFiles: ["code.py"],
      });
      expect(await readFile(join(cwd, "code.py"), "utf8")).toBe(reindented);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "reports a conflict instead of moving a renamed file the user edited (attributes changed: %s)",
    async (changeAttributes) => {
      // Regression: the restore patch detected renames, so undo moved the
      // user's edit to the old name (or, with a `.gitattributes` change, wrote
      // the old name from the snapshot and dropped the edit) without a conflict.
      const { cwd, git, snap } = await makeRepo();
      try {
        await initializeBranch(git, cwd);
        const content = "one\ntwo\nthree\nfour\nfive\n";
        await writeFile(join(cwd, "x.txt"), content);
        await writeFile(join(cwd, ".gitattributes"), "*.bin binary\n");
        await git(["add", "."]);
        await git(["commit", "-qm", "rename fixture"]);
        const prepared = await prepareBeforeTurn(snap, "rename-edit-session", defaultPool);
        expect(prepared.status).toBe("git");
        if (prepared.status !== "git") return;
        await rm(join(cwd, "x.txt"));
        await writeFile(join(cwd, "y.txt"), content);
        if (changeAttributes) await writeFile(join(cwd, ".gitattributes"), "*.dat binary\n");
        const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
        expect(finished.status).toBe("git");
        if (finished.status !== "git") return;
        const { beforeHash, afterHash } = finished.checkpoint;

        const edited = `${content}user line\n`;
        await writeFile(join(cwd, "y.txt"), edited);
        const conflict = { status: "conflict", conflictedFiles: ["y.txt"] };
        expect(await applyCheckpoint(snap, afterHash, beforeHash, true)).toEqual(conflict);
        expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual(conflict);
        expect(await readFile(join(cwd, "y.txt"), "utf8")).toBe(edited);
        await expect(readFile(join(cwd, "x.txt"))).rejects.toThrow();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  describe("a hunk git apply would place at an offset", () => {
    const block = (middle: string) => ["alpha", "beta", "gamma", middle, "delta", "eps", "zeta"];
    const fill = (from: number) => Array.from({ length: 20 }, (_, index) => `fill ${from + index}`);
    // Block 2 already holds what the turn writes into block 1.
    const file = (first: string, extra: string[] = []) =>
      `${[...extra, ...fill(0), ...block(first), ...fill(20), ...block("new")].join("\n")}\n`;
    // C-quoted, with a tab after it, in the patch's "--- " header.
    const name = "sub dir/naïve Ω.txt";

    async function turn() {
      const repo = await makeRepo();
      await initializeBranch(repo.git, repo.cwd);
      await mkdir(join(repo.cwd, "sub dir"));
      await writeFile(join(repo.cwd, name), file("old"));
      await repo.git(["add", "."]);
      await repo.git(["commit", "-qm", "blocks"]);
      const prepared = pendingCheckpoint(
        await prepareBeforeTurn(repo.snap, "offset-session", defaultPool),
      );
      if (!prepared) throw new Error("no checkpoint");
      await writeFile(join(repo.cwd, name), file("new"));
      // Patched ahead of `name`, so the offset belongs to the second patch.
      await writeFile(join(repo.cwd, "a.txt"), "added\n");
      const finished = completedCheckpoint(
        await finishAfterTurn(repo.snap, prepared, null, null, defaultPool),
      );
      if (!finished) throw new Error("no checkpoint");
      return { ...repo, ...finished };
    }

    it("refuses instead of rewriting an identical block elsewhere", async () => {
      const { cwd, snap, beforeHash, afterHash } = await turn();
      try {
        // The user edits the turn's line: only block 2 still matches the hunk.
        const edited = file("user");
        await writeFile(join(cwd, name), edited);
        const conflict = { status: "conflict", conflictedFiles: [name] };
        expect(await applyCheckpoint(snap, afterHash, beforeHash, true)).toEqual(conflict);
        expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual(conflict);
        expect(await readFile(join(cwd, name), "utf8")).toBe(edited);
        expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("added\n");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("still restores the turn's block when lines were only inserted above it", async () => {
      const { cwd, snap, beforeHash, afterHash } = await turn();
      try {
        await writeFile(join(cwd, name), file("new", ["user 1", "user 2"]));
        expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual({
          status: "applied",
          nestedRepositories: [],
          unreadableFiles: [],
          restoredFiles: ["a.txt", name],
        });
        expect(await readFile(join(cwd, name), "utf8")).toBe(file("old", ["user 1", "user 2"]));
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });
  });

  it("blames the patch, not the worktree, when the worktree still matches the snapshot", async () => {
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const prepared = await prepareBeforeTurn(snap, "drift-probe-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { beforeHash, afterHash } = finished.checkpoint;

      // Worktree back to exactly the before-snapshot, with a staged deletion
      // in the repository's own index: the probe must answer from an index it
      // seeds itself, or the user's staging state reads as worktree drift.
      // (A private repo never writes its index at all, which is the same
      // failure with an even blunter cause.)
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      expect((await git(["update-index", "--force-remove", "tracked.txt"])).code).toBe(0);

      // Force the check to fail the way an unparsable patch would.
      const failingCheck: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) =>
          args.includes("apply") && args.includes("--check")
            ? { stdout: "", stderr: "error: unrecognized input", code: 1 }
            : snap(args, options),
        { cwd: snap.cwd, env: snap.env },
      );

      // Real drift still reports a conflict.
      await writeFile(join(cwd, "tracked.txt"), "drifted\n");
      expect(await applyCheckpoint(failingCheck, beforeHash, afterHash)).toEqual({
        status: "conflict",
        conflictedFiles: [],
      });

      // An unrelated untracked file must NOT be misdiagnosed as a conflict:
      // the patch failed, not the worktree.
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await writeFile(join(cwd, "unrelated.txt"), "extra\n");
      expect(await applyCheckpoint(failingCheck, beforeHash, afterHash)).toEqual({
        status: "failed",
      });

      // An actual collision (reported by git apply as 'already exists in working directory')
      // IS a worktree conflict.
      const collisionCheck: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) =>
          args.includes("apply") && args.includes("--check")
            ? {
                stdout: "",
                stderr: "error: new-file.txt: already exists in working directory",
                code: 1,
              }
            : snap(args, options),
        { cwd: snap.cwd, env: snap.env },
      );
      expect(await applyCheckpoint(collisionCheck, beforeHash, afterHash)).toEqual({
        status: "conflict",
        conflictedFiles: ["new-file.txt"],
      });

      // The drift probe itself failing (`diff --quiet` exits 128, not 1) is a
      // git failure, not proof the worktree changed.
      const failingProbe: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) =>
          args.includes("diff") && args.includes("--quiet")
            ? { stdout: "", stderr: "fatal: unable to read 0123abc", code: 128 }
            : failingCheck(args, options),
        { cwd: snap.cwd, env: snap.env },
      );
      expect(await applyCheckpoint(failingProbe, beforeHash, afterHash)).toEqual({
        status: "failed",
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("never reports a restore as applied when the diff child was killed", async () => {
    // Regression: a killed `git diff` exits 1, which is also --exit-code's
    // "there were differences", so the truncated patch that --output already
    // wrote was applied and reported as a complete restore.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const prepared = await prepareBeforeTurn(snap, "diff-timeout-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;

      const timedOutDiff: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          if (args.includes("diff")) {
            // What runGit returns for a child it had to terminate, after
            // `--output` already wrote a valid patch prefix.
            await snap(args, options);
            return { stdout: "", stderr: "", code: 1, error: "timeout" as const };
          }
          return snap(args, options);
        },
        { cwd: snap.cwd, env: snap.env },
      );
      const { afterHash, beforeHash } = finished.checkpoint;
      expect(await applyCheckpoint(timedOutDiff, afterHash, beforeHash)).toEqual({
        status: "failed",
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rolls back what a failed git apply deleted or wrote, and spares drifted files", async () => {
    // Regression: `git apply` without an index deletes every patched path
    // before writing any, so a failed write left them missing.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const lines = (first: string, last = "l10") =>
        `${[first, "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9", last].join("\n")}\n`;
      await writeFile(join(cwd, "second.txt"), lines("l1"));
      await git(["add", "."]);
      await git(["commit", "-qm", "second"]);
      const prepared = await prepareBeforeTurn(snap, "apply-rollback-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await writeFile(join(cwd, "second.txt"), lines("L1"));
      await writeFile(join(cwd, "created.txt"), "created\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { afterHash, beforeHash } = finished.checkpoint;
      const read = async (name: string) =>
        (await readFile(join(cwd, name), "utf8")).replaceAll("\r\n", "\n");

      const failingApply = (mutate: () => Promise<void>, withCwd = true): GitRunner =>
        Object.assign(
          async (args: string[], options?: Parameters<GitRunner>[1]) => {
            if (!args.includes("apply") || args.includes("--check")) return snap(args, options);
            await mutate();
            return { stdout: "", stderr: "error: cannot write", code: 1 };
          },
          withCwd ? { cwd: snap.cwd, env: snap.env } : { env: snap.env },
        );

      // Undo: apply deleted every patched path, then failed.
      expect(
        await applyCheckpoint(
          failingApply(async () => {
            await rm(join(cwd, "tracked.txt"));
            await rm(join(cwd, "second.txt"));
            await rm(join(cwd, "created.txt"));
          }),
          afterHash,
          beforeHash,
        ),
      ).toEqual({ status: "failed" });
      expect(await read("tracked.txt")).toBe("turn\n");
      expect(await read("second.txt")).toBe(lines("L1"));
      expect(await read("created.txt")).toBe("created\n");

      // The same through a runner without a cwd (a host's `gitRunnerFactory`):
      // the rollback works in the worktree git names.
      expect(
        await applyCheckpoint(
          failingApply(async () => {
            await rm(join(cwd, "tracked.txt"));
            await rm(join(cwd, "second.txt"));
            await rm(join(cwd, "created.txt"));
          }, false),
          afterHash,
          beforeHash,
        ),
      ).toEqual({ status: "failed" });
      expect(await read("tracked.txt")).toBe("turn\n");
      expect(await read("second.txt")).toBe(lines("L1"));
      expect(await read("created.txt")).toBe("created\n");

      // Redo: apply created a file and deleted another. What it wrote in full
      // (target content) is removed; anything else at the added path is kept,
      // even an empty file: apply writes nothing when the path already
      // exists, so it may be a user's, created after `apply --check`.
      for (const [content, kept] of [
        ["created\n", false],
        ["", true],
        ["partial", true],
        ["user file\n", true],
      ] as const) {
        await rm(join(cwd, "created.txt"), { force: true });
        await writeFile(join(cwd, "tracked.txt"), "base\n");
        await writeFile(join(cwd, "second.txt"), lines("l1"));
        expect(
          await applyCheckpoint(
            failingApply(async () => {
              await writeFile(join(cwd, "created.txt"), content);
              await rm(join(cwd, "tracked.txt"));
            }),
            beforeHash,
            afterHash,
          ),
        ).toEqual(kept ? { status: "failed", interrupted: true } : { status: "failed" });
        expect(await read("tracked.txt")).toBe("base\n");
        expect(await read("second.txt")).toBe(lines("l1"));
        if (kept) expect(await read("created.txt")).toBe(content);
        else await expect(lstat(join(cwd, "created.txt"))).rejects.toThrow();
      }

      // Undo under CRLF conversion (a text attribute with core.autocrlf):
      // apply smudges what it writes. One file it wrote must revert, one it
      // never touched carries a user edit outside the hunks (so `apply
      // --check` passes) and must survive.
      await git(["config", "core.autocrlf", "true"]);
      await writeFile(join(cwd, ".gitattributes"), "*.txt text\n");
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await writeFile(join(cwd, "second.txt"), lines("L1", "mine"));
      await writeFile(join(cwd, "created.txt"), "created\n");
      expect(
        await applyCheckpoint(
          failingApply(async () => {
            await writeFile(join(cwd, "tracked.txt"), "base\r\n");
            await rm(join(cwd, "created.txt"));
          }),
          afterHash,
          beforeHash,
        ),
      ).toEqual({ status: "failed" });
      expect(await read("tracked.txt")).toBe("turn\n");
      expect(await read("created.txt")).toBe("created\n");
      expect(await read("second.txt")).toBe(lines("L1", "mine"));

      // Git never spawned: nothing was written, so a file the user deleted
      // since `apply --check` stays deleted instead of being rolled back.
      const unspawned: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          if (!args.includes("apply") || args.includes("--check")) return snap(args, options);
          await rm(join(cwd, "tracked.txt"));
          return { stdout: "", stderr: "spawn git ENOENT", code: 1, error: "unavailable" as const };
        },
        { cwd: snap.cwd, env: snap.env },
      );
      expect(await applyCheckpoint(unspawned, afterHash, beforeHash)).toEqual({ status: "failed" });
      await expect(lstat(join(cwd, "tracked.txt"))).rejects.toThrow();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  describe("files the user edited after the turn, when a restore fails", () => {
    const file = (first: string, last = "l10") =>
      `${[first, "l2", "l3", "l4", "l5", "l6", "l7", "l8", "l9", last].join("\n")}\n`;
    const mine = file("turn", "mine");

    /** A turn over `names` that the user then edited at the last line, and
     *  over `model.dat`, whose before content git cannot write: a real
     *  `git apply` deletes every file, then stops at it. */
    async function editedTurn(names: readonly string[], attributes = "") {
      const { cwd, git, snap } = await makeRepo();
      await initializeBranch(git, cwd);
      await git(["config", "filter.picky.clean", "cat"]);
      await git(["config", "filter.picky.smudge", "grep -v ^A"]);
      await git(["config", "filter.picky.required", "true"]);
      await writeFile(join(cwd, ".gitattributes"), `*.dat filter=picky\n${attributes}`);
      for (const name of names) {
        await mkdir(join(cwd, name, ".."), { recursive: true });
        await writeFile(join(cwd, name), file("base"));
      }
      await writeFile(join(cwd, "model.dat"), "A\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "edited", defaultPool));
      for (const name of names) await writeFile(join(cwd, name), file("turn"));
      await writeFile(join(cwd, "model.dat"), "B\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      for (const name of names) await writeFile(join(cwd, name), mine);
      /** `snap`, except that `mutate` stands in for (or follows) apply. */
      const failing = (mutate: () => Promise<void>, real = false): GitRunner =>
        Object.assign(
          async (args: string[], options?: Parameters<GitRunner>[1]) => {
            if (!args.includes("apply") || args.includes("--check") || args.includes("-R")) {
              return snap(args, options);
            }
            if (real) await snap(args, options);
            await mutate();
            return { stdout: "", stderr: "error: cannot write", code: 1 };
          },
          { cwd: snap.cwd, env: snap.env },
        );
      const undo = (runner: GitRunner = snap) =>
        applyCheckpoint(runner, after.afterHash, after.beforeHash);
      const read = (name: string) => readFile(join(cwd, name), "utf8");
      return { cwd, git, undo, failing, read };
    }

    it("keeps the edits of files git apply deleted and of files it rewrote", async () => {
      // Regression: the rollback restored the snapshot, which has no such edit.
      // Written before model.dat (names git's `--include` would read as globs)
      // and never written again, respectively.
      const names = ["a.txt", "dir/[b].txt", "dir/sp ace ü.txt", "z.txt"];
      const { cwd, undo, read } = await editedTurn(names);
      try {
        expect(await undo()).toEqual({ status: "failed" });
        for (const name of names) expect(await read(name)).toBe(mine);
        expect(await read("model.dat")).toBe("B\n");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("reads line endings git converted as the same content", async () => {
      const { cwd, undo, read } = await editedTurn(["a.txt"], "*.txt text eol=crlf\n");
      try {
        expect(await undo()).toEqual({ status: "failed" });
        expect((await read("a.txt")).replaceAll("\r\n", "\n")).toBe(mine);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("keeps the edits when git cannot tell which files have any", async () => {
      const { cwd, undo, failing, read } = await editedTurn(["a.txt"]);
      const inner = failing(() => rm(join(cwd, "a.txt")));
      const unhashed: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) =>
          args.includes("hash-object")
            ? { stdout: "", stderr: "fatal: could not open", code: 128 }
            : inner(args, options),
        { cwd: inner.cwd, env: inner.env },
      );
      try {
        expect(await undo(unhashed)).toEqual({ status: "failed" });
        expect(await read("a.txt")).toBe(mine);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("spares a file saved meanwhile, and names a folder with the earlier edits", async () => {
      const { cwd, undo, failing, read } = await editedTurn(["sub/b.txt", "z.txt"]);
      let savedEdits: string | undefined;
      try {
        const result = await undo(
          failing(async () => {
            await rm(join(cwd, "sub"), { recursive: true });
            await writeFile(join(cwd, "z.txt"), "saved meanwhile\n");
          }),
        );
        if (result.status === "failed") savedEdits = result.savedEdits;
        expect(result).toEqual({
          status: "failed",
          interrupted: true,
          savedEdits: expect.stringContaining("omp-undo-redo-edits-"),
        });
        expect(await read("z.txt")).toBe("saved meanwhile\n");
        expect(await read("sub/b.txt")).toBe(mine);
        for (const name of ["sub/b.txt", "z.txt"]) {
          expect(await readFile(join(savedEdits!, name), "utf8")).toBe(mine);
        }
        // It now sits directly in the shared temp directory. Created as the
        // parent of `sub`, the first file's folder.
        if (process.platform !== "win32") {
          expect((await stat(savedEdits!)).mode & 0o777).toBe(0o700);
        }
      } finally {
        await rm(cwd, { recursive: true, force: true });
        if (savedEdits) await rm(savedEdits, { recursive: true, force: true });
      }
    });

    it("keeps an edit made to a file after git apply rewrote it", async () => {
      const { cwd, undo, failing, read } = await editedTurn(["a.txt"]);
      const both = (first: string) => file(first, "mine\nsaved meanwhile");
      let savedEdits: string | undefined;
      try {
        const result = await undo(failing(() => writeFile(join(cwd, "a.txt"), both("base")), true));
        if (result.status === "failed") savedEdits = result.savedEdits;
        expect(await read("a.txt")).toBe(both("turn"));
        expect(savedEdits).toBeDefined();
      } finally {
        await rm(cwd, { recursive: true, force: true });
        if (savedEdits) await rm(savedEdits, { recursive: true, force: true });
      }
    });
  });

  it("fails and rolls back when git apply exits 0 but could not delete a file", async () => {
    // Regression: git only warns when it cannot unlink a file (Windows, file
    // held open) and still exits 0.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const prepared = await prepareBeforeTurn(snap, "apply-locked-session", defaultPool);
      expect(prepared.status).toBe("git");
      if (prepared.status !== "git") return;
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await writeFile(join(cwd, "created.txt"), "created\n");
      const finished = await finishAfterTurn(snap, prepared.checkpoint, null, null, defaultPool);
      expect(finished.status).toBe("git");
      if (finished.status !== "git") return;
      const { afterHash, beforeHash } = finished.checkpoint;

      const lockedApply: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          const result = await snap(args, options);
          if (args.includes("apply") && !args.includes("--check")) {
            await writeFile(join(cwd, "created.txt"), "created\n");
          }
          return result;
        },
        { cwd: snap.cwd, env: snap.env },
      );
      // Rollback leaves the worktree at the source, so a retry is offered.
      expect(await applyCheckpoint(lockedApply, afterHash, beforeHash)).toEqual({
        status: "failed",
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
      expect(await readFile(join(cwd, "created.txt"), "utf8")).toBe("created\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("rolls nothing back when git apply stopped at its own check, and reports a conflict", async () => {
    // Regression: the user deleting or truncating a patched file between
    // `apply --check` and apply fails apply before it writes anything, and
    // the rollback then read those edits as apply's and reverted them. The
    // restore reports them as a conflict instead.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "b.txt"), "b\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "b"]);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "apply-check", defaultPool));
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await writeFile(join(cwd, "b.txt"), "turn b\n");
      await writeFile(join(cwd, "new.txt"), "new\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      const editAfterCheck: GitRunner = Object.assign(
        async (args: string[], options?: Parameters<GitRunner>[1]) => {
          const result = await snap(args, options);
          if (args.includes("--check") && args.includes("-v")) {
            await rm(join(cwd, "b.txt"));
            await rm(join(cwd, "new.txt"));
            await writeFile(join(cwd, "tracked.txt"), "");
          }
          return result;
        },
        { cwd: snap.cwd, env: snap.env },
      );
      expect(await applyCheckpoint(editAfterCheck, after.afterHash, after.beforeHash)).toEqual({
        status: "conflict",
        conflictedFiles: ["b.txt", "new.txt", "tracked.txt"],
      });
      await expect(lstat(join(cwd, "b.txt"))).rejects.toThrow();
      await expect(lstat(join(cwd, "new.txt"))).rejects.toThrow();
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "rolls back paths that start with a quote or hold a newline",
    async () => {
      // Regression: hash-object --stdin-paths unquotes a line starting with
      // `"` and died ("badly quoted") on the whole batch, so nothing reverted.
      const { cwd, git, snap } = await makeRepo();
      try {
        await initializeBranch(git, cwd);
        const names = ['"quoted.txt', "new\nline.txt", "tracked.txt"];
        // Deleted by the turn, so undo adds them back: the rollback must remove them.
        const gone = ['"gone.txt', "gone\nline.txt"];
        for (const name of [...names, ...gone]) await writeFile(join(cwd, name), "base\n");
        await git(["add", "."]);
        await git(["commit", "-qm", "odd names"]);
        const before = pendingCheckpoint(await prepareBeforeTurn(snap, "odd-names", defaultPool));
        for (const name of names) await writeFile(join(cwd, name), "turn\n");
        for (const name of gone) await rm(join(cwd, name));
        const after = completedCheckpoint(
          await finishAfterTurn(snap, before, null, null, defaultPool),
        );

        const failingApply: GitRunner = Object.assign(
          async (args: string[], options?: Parameters<GitRunner>[1]) => {
            if (!args.includes("apply") || args.includes("--check")) return snap(args, options);
            for (const name of [...names, ...gone]) await writeFile(join(cwd, name), "base\n");
            return { stdout: "", stderr: "error: cannot write", code: 1 };
          },
          { cwd: snap.cwd, env: snap.env },
        );
        expect(await applyCheckpoint(failingApply, after.afterHash, after.beforeHash)).toEqual({
          status: "failed",
        });
        for (const name of names) expect(await readFile(join(cwd, name), "utf8")).toBe("turn\n");
        for (const name of gone) await expect(lstat(join(cwd, name))).rejects.toThrow();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );

  it("rolls back a file a failed smudge filter left empty", async () => {
    // Git LFS missing an object (`git lfs prune`) fails apply's smudge after
    // apply created the file, which emptied the current content of the file.
    // `grep -v ^A` fails (exit 1) on "A\n" only, so restoring "B\n" works.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await git(["config", "filter.picky.clean", "cat"]);
      await git(["config", "filter.picky.smudge", "grep -v ^A"]);
      await git(["config", "filter.picky.required", "true"]);
      await writeFile(join(cwd, ".gitattributes"), "*.dat filter=picky\n");
      await git(["add", "."]);
      await git(["commit", "-qm", "attributes"]);
      await writeFile(join(cwd, "model.dat"), "A\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "failed-smudge", defaultPool));
      await writeFile(join(cwd, "model.dat"), "B\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "failed",
      });
      expect(await readFile(join(cwd, "model.dat"), "utf8")).toBe("B\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps a checkpoint on its own refs when git refuses the promotion", async () => {
    // A ref reaped mid-turn fails the transaction's `delete <ref> <hash>`.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "promotion", defaultPool));
      await writeFile(join(cwd, "tracked.txt"), "after\n");
      const checkpoint = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      const store = gitRunner(cwd, storeEnv(checkpoint.repository));
      await text(store, ["update-ref", "-d", checkpoint.afterRef]);

      expect(await retainCheckpointForResume(snap, "promotion", checkpoint)).toBe(checkpoint);
      expect(await text(store, ["rev-parse", checkpoint.beforeRef])).toBe(checkpoint.beforeHash);
      const refs = await privateRefs(cwd);
      expect(refs.filter((ref) => ref.startsWith(HISTORY_REF_ROOT))).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fails an undo whose snapshot lost an object instead of restoring the rest", async () => {
    // README: the user's history rewritten and pruned (filter-repo, BFG) loses
    // a blob the store borrows from the repository; notes.txt's is the store's own.
    const { cwd, git, snap } = await makeRepo();
    try {
      await initializeBranch(git, cwd);
      await writeFile(join(cwd, "notes.txt"), "before-only\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "lost-object", defaultPool));
      await writeFile(join(cwd, "tracked.txt"), "turn\n");
      await writeFile(join(cwd, "notes.txt"), "turn\n");
      const after = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );
      const blob = await text(snap, ["rev-parse", `${after.beforeHash}:tracked.txt`]);
      await rm(join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

      expect(await applyCheckpoint(snap, after.afterHash, after.beforeHash)).toEqual({
        status: "failed",
      });
      expect(await readFile(join(cwd, "tracked.txt"), "utf8")).toBe("turn\n");
      expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("turn\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("writes nothing outside the worktree for a snapshot tree entry named ..", async () => {
    const { cwd, git, snap } = await makeRepo();
    const escaped = join(cwd, "..", `${cwd.slice(cwd.lastIndexOf(sep) + 1)}-escaped.txt`);
    try {
      await initializeBranch(git, cwd);
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, "dotdot", defaultPool));
      const blob = await text(snap, ["hash-object", "-w", "--stdin"], { stdin: "escaped\n" });
      const inner = await text(snap, ["mktree"], {
        stdin: `100644 blob ${blob}\t${escaped.slice(escaped.lastIndexOf(sep) + 1)}\n`,
      });
      const tracked = await text(snap, ["rev-parse", `${before.beforeHash}:tracked.txt`]);
      // Written raw: a Git whose mktree refused `..` must not hide the case,
      // since a tampered store need not be written by git.
      const raw = join(cwd, ".git", "dotdot-tree");
      await writeFile(
        raw,
        Buffer.concat([
          Buffer.from("40000 ..\0"),
          Buffer.from(inner, "hex"),
          Buffer.from("100644 tracked.txt\0"),
          Buffer.from(tracked, "hex"),
        ]),
      );
      const tree = await text(snap, ["hash-object", "-w", "--literally", "-t", "tree", raw]);
      const crafted = await text(snap, ["commit-tree", tree, "-m", "crafted"]);

      expect(await applyCheckpoint(snap, before.beforeHash, crafted)).toEqual({
        status: "failed",
      });
      await expect(lstat(escaped)).rejects.toThrow();
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(escaped, { force: true });
    }
  });
});

describe("applyCheckPaths", () => {
  it("names each refused path once, in git's order", () => {
    const stderr = [
      "error: patch failed: src/a.ts:12",
      "error: src/a.ts: patch does not apply",
      "error: notes: v2.md: patch does not apply",
      "error: new.txt: already exists in working directory",
      "error: gone.txt: No such file or directory",
      "error: link: wrong type",
      "error: run.sh has type 100644, expected 100755",
      "error: src/a.ts: patch does not apply",
      "error: unrecognized input",
      "",
    ].join("\r\n");
    expect(applyCheckPaths(stderr)).toEqual([
      "src/a.ts",
      "notes: v2.md",
      "new.txt",
      "gone.txt",
      "link",
      "run.sh",
    ]);
  });
});

describe("files moved out of a nested repository", () => {
  /** A repository with a nested one, `sub`, holding `files` (path = content). */
  async function withNested(files: string[], commit: boolean) {
    const { cwd, git, snap } = await makeRepo();
    await initializeBranch(git, cwd);
    await mkdir(join(cwd, "sub", "src"), { recursive: true });
    for (const file of files) await writeFile(join(cwd, "sub", file), `${file}\n`);
    const subGit = gitRunner(join(cwd, "sub"));
    await subGit(["init", "-q"]);
    if (commit) {
      const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
      await subGit([...identity, "commit", "-q", "--allow-empty", "-m", "s"]);
    }
    return { cwd, snap, at: (path: string) => join(cwd, path) };
  }

  it.each([
    ["committed", true],
    ["commitless", false],
  ])("undo and redo leave them, and only them, in place (%s)", async (name, commit) => {
    const sessionId = `moved-out-${name}`;
    const { cwd, snap, at } = await withNested(
      ["moved", "edited", "copied", "linked", "src/deep"],
      commit,
    );
    try {
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      await rename(at("sub/moved"), at("moved"));
      await rename(at("sub/edited"), at("edited"));
      await appendFile(at("edited"), "more\n");
      await rename(at("sub/src"), at("src"));
      // Still in the nested repository, so nothing is lost by deleting these.
      await copyFile(at("sub/copied"), at("copied"));
      await link(at("sub/linked"), at("linked"));
      await writeFile(at("created"), "created\n");
      const { beforeHash, afterHash } = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      const applied = {
        status: "applied",
        nestedRepositories: ["edited", "moved", "src/deep", "sub"],
        unreadableFiles: [],
        restoredFiles: ["copied", "created", "linked"],
      };
      const kept = [".git", "edited", "moved", "src", "sub", "tracked.txt"];
      for (let round = 0; round < 2; round += 1) {
        expect(await applyCheckpoint(snap, afterHash, beforeHash)).toEqual(applied);
        expect((await readdir(cwd)).sort()).toEqual(kept);
        expect(await readFile(at("edited"), "utf8")).toBe("edited\nmore\n");
        expect(await readFile(at("src/deep"), "utf8")).toBe("src/deep\n");
        expect((await readdir(at("sub"))).sort()).toEqual([".git", "copied", "linked"]);
        expect(await applyCheckpoint(snap, beforeHash, afterHash)).toEqual(applied);
        expect((await readdir(cwd)).sort()).toEqual(
          [...kept, "copied", "created", "linked"].sort(),
        );
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it("undo still restores a file or folder whose place a moved file took", async () => {
    const sessionId = "moved-out-clash";
    const { cwd, snap, at } = await withNested(["a", "b"], true);
    try {
      await writeFile(at("x"), "file\n");
      await mkdir(at("y"));
      await writeFile(at("y/old"), "old\n");
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      await rm(at("x"));
      await mkdir(at("x"));
      await rename(at("sub/a"), at("x/a"));
      await rm(at("y"), { recursive: true });
      await rename(at("sub/b"), at("y"));
      const { beforeHash, afterHash } = completedCheckpoint(
        await finishAfterTurn(snap, before, null, null, defaultPool),
      );

      expect(await applyCheckpoint(snap, afterHash, beforeHash)).toMatchObject({
        status: "applied",
        nestedRepositories: ["sub"],
      });
      expect(await readFile(at("x"), "utf8")).toBe("file\n");
      expect(await readFile(at("y/old"), "utf8")).toBe("old\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });

  it("undo deletes a new file that got a deleted nested file's inode number", async () => {
    const sessionId = "moved-out-inode-reuse";
    const { cwd, snap, at } = await withNested(["old"], true);
    try {
      const before = pendingCheckpoint(await prepareBeforeTurn(snap, sessionId, defaultPool));
      await rename(at("sub/old"), at("created"));
      // Same number, other times: what a reused inode looks like.
      const nestedFiles = new Map(
        [...before.nestedFiles!].map(([id, file]) => [
          id,
          { ...file, birthtimeNs: 1n, mtimeNs: 1n },
        ]),
      );
      const { beforeHash, afterHash } = completedCheckpoint(
        await finishAfterTurn(snap, { ...before, nestedFiles }, null, null, defaultPool),
      );
      expect(await applyCheckpoint(snap, afterHash, beforeHash)).toMatchObject({
        nestedRepositories: ["sub"],
        restoredFiles: ["created"],
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await releasePersistentSnapshotIndices([sessionId]);
    }
  });
});

describe("pathsOutsideSnapshots", () => {
  // Git's answers as the runner hands them over: decoded text, a byte that
  // is not UTF-8 already turned into U+FFFD.
  const objectId = "a".repeat(40);
  const fakeGit = (trees: Record<string, string[]>): GitRunner =>
    (async (args: string[]) => {
      if (args[0] === "cat-file") {
        const marker = args[2] === "T" ? "Unreadable directory outside snapshot: locked/" : "";
        return { stdout: `tree x\n\nsnapshot\n\n${marker}`, stderr: "", code: 0 };
      }
      if (args[0] === "ls-tree") {
        const entries = trees[args.at(-1)!]!.map((path) => `100644 blob ${objectId}\t${path}\0`);
        return { stdout: entries.join(""), stderr: "", code: 0 };
      }
      throw new Error(`unexpected git ${args.join(" ")}`);
    }) as GitRunner;

  it("pins an unopened folder and its own path, and refuses only a pin that is not UTF-8", async () => {
    const pins = async (source: string[]) =>
      (await pathsOutsideSnapshots(fakeGit({ S: source, T: [] }), "S", "T"))?.keptPins ?? null;
    expect(await pins(["locked/a", "elsewhere"])).toEqual([`100644 blob ${objectId}\tlocked/a\0`]);
    expect(await pins(["locked"])).toEqual([`100644 blob ${objectId}\tlocked\0`]);
    // A pin would land on the U+FFFD spelling and leave the real file to the patch.
    expect(await pins(["locked/a\uFFFDb"])).toBeNull();
    // Outside the pinned folders the patch carries raw bytes: no reason to refuse.
    expect(await pins(["other/a\uFFFDb"])).toEqual([]);
  });
});

describe("nestedRepositoryPins", () => {
  it("refuses a pin that is not UTF-8, which would leave the real file to the patch", () => {
    const change = (path: string) => ({
      sourceMode: "100644",
      targetMode: "000000",
      sourceSha: "a".repeat(40),
      targetSha: "0".repeat(40),
      status: "D",
      path,
    });
    expect(nestedRepositoryPins([change("sub/a\uFFFDb")], ["sub"])).toBeNull();
    expect(nestedRepositoryPins([change("other/a\uFFFDb")], ["sub"])).toEqual([]);
  });
});

describe("pathsBeyondLinks", () => {
  // A directory link: a junction on Windows (no privilege needed), a symlink elsewhere.
  it("names paths below a link, never the link itself or a missing directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-undo-redo-links-"));
    try {
      await mkdir(join(root, "real", "deep"), { recursive: true });
      await mkdir(join(root, "target"));
      await symlink(join(root, "target"), join(root, "real", "link"), "junction");
      expect(
        await pathsBeyondLinks(root, [
          "real/link/a.txt",
          "real/deep/b.txt",
          "real/link",
          "real/link/sub/c.txt",
          "missing/d.txt",
          "top.txt",
        ]),
      ).toEqual(["real/link/a.txt", "real/link/sub/c.txt"]);
      // A link the same patch removes is not an obstacle.
      expect(await pathsBeyondLinks(root, ["real/link/a.txt"], new Set(["real/link"]))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
