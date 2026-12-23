import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createGitRunner } from "../src/infra/git-runner.js";
import { storeRootDirectory } from "../src/infra/paths.js";
import { finishAfterTurn, prepareBeforeTurn } from "../src/snapshot/capture.js";
import { defaultPool } from "../src/snapshot/index-leases.js";
import { applyCheckpoint } from "../src/snapshot/restore.js";
import { snapshotRunnerEnv } from "../src/store/git-store.js";
import { ensurePrivateGitRepository } from "../src/store/private-store.js";
import type { GitRepository, GitRunner } from "../src/types.js";
import { git, gitRepository, makeRepository, rmRetry } from "./helpers/index.js";

const execFileAsync = promisify(execFile);

const guide = readFileSync(new URL("../docs/troubleshooting.md", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
);

/** The commands under a heading of docs/troubleshooting.md, exactly as users
 *  copy them. */
function documented(heading: string): { sh: string; powershell: string } {
  const section = guide.split(`\n## ${heading}\n`)[1]?.split("\n## ")[0] ?? "";
  return {
    sh: /```sh\n([\s\S]*?)\n```/.exec(section)?.[1] ?? "",
    powershell: /```powershell\n([\s\S]*?)\n```/.exec(section)?.[1] ?? "",
  };
}

// This heading's anchor is linked from manualRestoreMessage
// (src/shared-texts.ts): rename both together.
const restoreFiles = documented("Restoring files after an interrupted undo or redo");
const deleteSnapshots = documented("Deleting snapshots old versions left in a repository");
const deleteBlobStore = documented("Deleting the old blob store");

// Names the cause when a heading or fence is renamed.
it("finds the documented commands", () => {
  expect(restoreFiles.sh).toContain("git read-tree");
  expect(restoreFiles.powershell).toContain("git read-tree");
  expect(deleteSnapshots.sh).toContain("rm -rf");
  expect(deleteSnapshots.powershell).toContain("Remove-Item");
  expect(deleteBlobStore.sh).toContain("rm -rf");
  expect(deleteBlobStore.powershell).toContain("Remove-Item");
});

/** Git Bash on Windows (a bare `bash` there may be WSL's), `bash` elsewhere. */
function findBash(): string | undefined {
  if (process.platform !== "win32") {
    return spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0 ? "bash" : undefined;
  }
  const exec = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
  const bash = resolve(exec, "..", "..", "..", "bin", "bash.exe");
  return existsSync(bash) ? bash : undefined;
}

const powershells = (process.platform === "win32" ? ["powershell", "pwsh"] : ["pwsh"]).filter(
  (shell) =>
    spawnSync(shell, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore", windowsHide: true })
      .status === 0,
);

type Shell = {
  name: string;
  language: "sh" | "powershell";
  extension: string;
  run: (file: string) => string[];
};
const shells: Shell[] = [];
const bash = findBash();
if (bash) shells.push({ name: "bash", language: "sh", extension: "sh", run: (f) => [bash, f] });
for (const ps of powershells) {
  shells.push({
    name: ps,
    language: "powershell",
    extension: "ps1",
    run: (f) => [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", f],
  });
}

async function runCommands({ extension, run }: Shell, commands: string, cwd: string) {
  const scratch = await mkdtemp(join(tmpdir(), "omp-undo-redo-recover-script-"));
  try {
    const file = join(scratch, `commands.${extension}`);
    await writeFile(file, `${commands}\n`);
    const [command, ...args] = run(file);
    // A user's shell, not this test's: no inherited GIT_* variables.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    await execFileAsync(command, args, { cwd, env, windowsHide: true });
  } finally {
    await rmRetry(scratch);
  }
}

type Workspace = { cwd: string; repository: GitRepository; snap: GitRunner; cleanup: string[] };

async function gitWorkspace(): Promise<Workspace> {
  const cwd = realpathSync.native(await makeRepository("omp-undo-redo-recover-git-"));
  const repository = await gitRepository(cwd);
  const snap = createGitRunner(cwd, { env: snapshotRunnerEnv(repository) });
  return { cwd, repository, snap, cleanup: [cwd] };
}

async function privateWorkspace(): Promise<Workspace> {
  const cwd = realpathSync.native(await mkdtemp(join(tmpdir(), "omp-undo-redo-recover-private-")));
  const repository = await ensurePrivateGitRepository(
    (dir, env) => createGitRunner(dir, env ? { env } : undefined),
    cwd,
    storeRootDirectory(),
  );
  if (!repository) throw new Error("private repo init failed");
  const snap = createGitRunner(cwd, { env: snapshotRunnerEnv(repository) });
  return { cwd, repository, snap, cleanup: [cwd, repository.storeDir] };
}

const UNICODE = "sp ace ü.txt";

/** The documented procedure against snapshots the extension really took: a turn,
 *  then an `/undo` of it killed halfway, then the commands with the hashes the
 *  recovery warning prints (before = the turn's after-snapshot, result = its
 *  before-snapshot). */
describe.each(shells)("documented recovery commands ($name)", (shell) => {
  it.each([
    ["Git mode", gitWorkspace],
    ["Private-Git mode", privateWorkspace],
  ] as const)(
    "put a half-undone worktree back at the 'before' snapshot in %s",
    async (mode, makeWorkspace) => {
      const { cwd, repository, snap, cleanup } = await makeWorkspace();
      const put = async (path: string, content: string) => {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), content);
      };
      const read = (path: string) => readFile(join(cwd, path), "utf8").catch(() => null);
      try {
        await put("a.txt", "v1");
        await put("c.txt", "new1");
        await put(UNICODE, "f1");
        await put("sub/x.txt", "x1");
        await put("u.txt", "u1");
        if (mode === "Git mode") {
          await put("staged.txt", "staged");
          await git(cwd, ["add", "staged.txt"]);
        }
        const pending = await prepareBeforeTurn(
          snap,
          `recover-${mode}`,
          defaultPool,
          undefined,
          repository,
        );
        if (pending.status !== "git") throw new Error(`no before-snapshot: ${pending.reason}`);
        await put("a.txt", "v2");
        await rm(join(cwd, "c.txt"));
        await put("d.txt", "d2");
        await put(UNICODE, "f2");
        await rm(join(cwd, "sub"), { recursive: true });
        const turn = await finishAfterTurn(snap, pending.checkpoint, null, null, defaultPool);
        if (turn.status !== "git") throw new Error(`no after-snapshot: ${turn.reason}`);
        const { beforeHash, afterHash } = turn.checkpoint;

        // `/undo` (after -> before) killed halfway, then an unrelated edit.
        await put("a.txt", "v1");
        await put("c.txt", "new1");
        await rm(join(cwd, UNICODE));
        await put("sub/x.txt", "x1");
        await put("u.txt", "user edit");
        expect((await applyCheckpoint(snap, afterHash, beforeHash, true)).status).not.toBe(
          "applied",
        );
        const realIndex =
          mode === "Git mode"
            ? [await git(cwd, ["ls-files", "-s"]), await git(cwd, ["rev-parse", "HEAD"])]
            : [];

        const filled = restoreFiles[shell.language]
          .replace("<store>", repository.storeDir)
          .replace("<before-hash>", afterHash)
          .replace("<result-hash>", beforeHash);
        await runCommands(shell, filled, cwd);

        expect(await read("a.txt")).toBe("v2");
        expect(await read("c.txt")).toBeNull();
        expect(await read("d.txt")).toBe("d2");
        expect(await read(UNICODE)).toBe("f2");
        expect(await read("sub/x.txt")).toBeNull();
        expect(await read("u.txt")).toBe("user edit");
        // The next `/undo` now applies, exactly as if the first had never run.
        expect((await applyCheckpoint(snap, afterHash, beforeHash, true)).status).toBe("applied");
        if (mode === "Git mode") {
          expect([
            await git(cwd, ["ls-files", "-s"]),
            await git(cwd, ["rev-parse", "HEAD"]),
          ]).toEqual(realIndex);
        }
      } finally {
        for (const path of cleanup) await rmRetry(path);
      }
    },
    60_000,
  );
});

// These commands delete for real: refuse to run any that could reach the home
// folder of whoever runs this test.
const REACHES_HOME = /~|home|profile|\.omp/i;

describe.each(shells)("documented deletion commands ($name)", (shell) => {
  it("delete only the snapshots an old version left in the repository", async () => {
    const cwd = await makeRepository("omp-undo-redo-delete-refs-");
    try {
      const list = ["for-each-ref", "--format=%(refname) %(objectname)"];
      await git(cwd, ["update-ref", "refs/keep/omp-undo-redo", "HEAD"]);
      const kept = await git(cwd, list);
      await git(cwd, ["update-ref", "refs/omp-undo-redo/history/s/1/before", "HEAD"]);
      await git(cwd, ["update-ref", "refs/omp-undo-redo/v2/o/1/after", "HEAD"]);
      const history = join(cwd, ".git", "omp-undo-redo", "history");
      await mkdir(history, { recursive: true });
      await writeFile(join(history, "s.json"), "{}");

      expect(deleteSnapshots[shell.language]).not.toMatch(REACHES_HOME);
      await runCommands(shell, deleteSnapshots[shell.language], cwd);

      expect(await git(cwd, list)).toBe(kept);
      expect(existsSync(join(cwd, ".git", "omp-undo-redo"))).toBe(false);
      expect(await git(cwd, ["status", "--porcelain"])).toBe("");
    } finally {
      await rmRetry(cwd);
    }
  });

  it("delete the old blob store and keep current data", async () => {
    const base = realpathSync.native(await mkdtemp(join(tmpdir(), "omp-undo-redo-delete-blobs-")));
    try {
      const root = join(base, "store root");
      // Point the commands at a scratch store instead of the documented default.
      const [documentedRoot, scratchRoot] =
        shell.language === "sh"
          ? ["~/.omp/omp-undo-redo", `'${root.replaceAll("\\", "/")}'`]
          : ["$HOME\\.omp\\omp-undo-redo", root];
      const parts = deleteBlobStore[shell.language].split(documentedRoot);
      expect(parts).toHaveLength(2);
      expect(parts.join("")).not.toMatch(REACHES_HOME);

      const current = ["debug.log", "repos/a.git/refs/keep", "runtime/1/runtime.json"];
      const old = "blobs trees refs locks leases journals history git-indexes".split(" ");
      for (const path of [...current, ...old.map((dir) => `${dir}/x/file`)]) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), "");
      }

      await runCommands(shell, parts.join(scratchRoot), base);

      expect((await readdir(root)).sort()).toEqual(["debug.log", "repos", "runtime"]);
      for (const path of current) expect(existsSync(join(root, path))).toBe(true);
    } finally {
      await rmRetry(base);
    }
  });
});
