import { chmod, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createGitRunner } from "../../src/infra/git-runner.js";
import { finishAfterTurn, prepareBeforeTurn } from "../../src/snapshot/capture.js";
import { defaultPool } from "../../src/snapshot/index-leases.js";
import { applyCheckpoint } from "../../src/snapshot/restore.js";
import type { GitRunner } from "../../src/types.js";
import { makeRepository, rmRetry, snapshotEnv } from "../helpers/index.js";

const posix = process.platform !== "win32";
// Windows keeps only the write bit.
const PRIVATE = posix ? 0o600 : 0o444;

let cwd: string;
let git: GitRunner;

beforeEach(async () => {
  cwd = await makeRepository("omp-undo-redo-permissions-");
  git = createGitRunner(cwd, { env: await snapshotEnv(cwd) });
});

afterEach(() => rmRetry(cwd));

async function write(name: string, text: string, mode: number): Promise<void> {
  const path = join(cwd, name);
  await rm(path, { force: true });
  await writeFile(path, text);
  await chmod(path, mode);
}

async function file(name: string): Promise<[text: string, mode: number]> {
  const path = join(cwd, name);
  return [await readFile(path, "utf8"), (await stat(path)).mode & 0o777];
}

/** The snapshots around one turn that does `edit`. */
async function turn(edit: () => Promise<void>): Promise<{ before: string; after: string }> {
  const started = await prepareBeforeTurn(git, "permissions", defaultPool);
  if (started.status !== "git") throw new Error(started.reason);
  await edit();
  const ended = await finishAfterTurn(git, started.checkpoint, null, null, defaultPool);
  if (ended.status !== "git") throw new Error(ended.reason);
  return { before: ended.checkpoint.beforeHash, after: ended.checkpoint.afterHash };
}

/** A runner whose `git apply` writes everything and then reports a failure. */
const failingApply = (): GitRunner =>
  Object.assign(
    async (args: string[], options?: Parameters<GitRunner>[1]) => {
      const result = await git(args, options);
      return args.includes("apply") && !args.includes("--check") && !args.includes("-R")
        ? { ...result, code: 1, stderr: "error: unable to write file" }
        : result;
    },
    { cwd: git.cwd, env: git.env },
  );

it.each([
  ["", false],
  [", also when .gitattributes changes", true],
])("undo and redo keep a private file private%s", async (_, attributes) => {
  await write("id_rsa", "old key\n", PRIVATE);
  const { before, after } = await turn(async () => {
    await write("id_rsa", "new key\n", PRIVATE);
    if (attributes) await writeFile(join(cwd, ".gitattributes"), "*.txt eol=lf\n");
  });
  expect(await applyCheckpoint(git, after, before)).toMatchObject({ status: "applied" });
  expect(await file("id_rsa")).toEqual(["old key\n", PRIVATE]);
  expect(await applyCheckpoint(git, before, after)).toMatchObject({ status: "applied" });
  expect(await file("id_rsa")).toEqual(["new key\n", PRIVATE]);
});

it("a failed undo that is rolled back keeps private files private", async () => {
  await write("id_rsa", "old key\n", PRIVATE);
  const { before, after } = await turn(async () => {
    await write("id_rsa", "new key\n", PRIVATE);
    await write("created.pem", "created\n", PRIVATE);
  });
  expect(await applyCheckpoint(failingApply(), after, before)).toEqual({ status: "failed" });
  expect(await file("id_rsa")).toEqual(["new key\n", PRIVATE]);
  expect(await file("created.pem")).toEqual(["created\n", PRIVATE]);
});

it.runIf(posix)("undo and redo change only the executable bit a turn changed", async () => {
  await write("private.sh", "old\n", 0o700);
  await write("shared.sh", "old\n", 0o664);
  const { before, after } = await turn(async () => {
    await write("private.sh", "new\n", 0o600);
    await write("shared.sh", "new\n", 0o775);
  });
  expect(await applyCheckpoint(git, after, before)).toMatchObject({ status: "applied" });
  expect([await file("private.sh"), await file("shared.sh")]).toEqual([
    ["old\n", 0o700],
    ["old\n", 0o664],
  ]);
  expect(await applyCheckpoint(git, before, after)).toMatchObject({ status: "applied" });
  expect([await file("private.sh"), await file("shared.sh")]).toEqual([
    ["new\n", 0o600],
    ["new\n", 0o775],
  ]);
});

it.runIf(posix)("never changes the permissions of a file behind a symlink", async () => {
  await write("target.txt", "target\n", 0o644);
  await symlink("target.txt", join(cwd, "node"));
  const { before, after } = await turn(() => write("node", "regular\n", 0o600));
  await applyCheckpoint(failingApply(), after, before);
  expect(await file("target.txt")).toEqual(["target\n", 0o644]);
  await rm(join(cwd, "node"));
  await write("node", "regular\n", 0o600);
  expect(await applyCheckpoint(git, after, before)).toMatchObject({ status: "applied" });
  expect(await file("node")).toEqual(["target\n", 0o644]);
});
