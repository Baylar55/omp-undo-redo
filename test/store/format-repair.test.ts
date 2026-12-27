import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureGitSnapshotStore } from "../../src/store/git-store.js";
import { privateRepositoryPath } from "../../src/store/setup.js";
import type { GitRunner } from "../../src/types.js";

const { fake } = vi.hoisted(() => ({
  fake: {
    /** Outcome of each config read after the first; "ok" once used up. */
    reads: [] as string[],
    /** Error code of each rename of the store; "ok" once used up. */
    renames: [] as string[],
    /** Error code of every listing of the store's refs; "" lists them. */
    refs: "",
    configReads: 0,
    events: [] as Array<Record<string, unknown>>,
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (path: string, encoding: "utf8") => {
      if (basename(path) === "config" && fake.configReads++ > 0) {
        const step = fake.reads.shift() ?? "ok";
        if (step === "replaced") return "[core]\n\tbare = true\n";
        if (step !== "ok") throw Object.assign(new Error(step), { code: step });
      }
      return actual.readFile(path, encoding);
    },
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (basename(String(args[0])) === "refs" && fake.refs)
        throw Object.assign(new Error(fake.refs), { code: fake.refs });
      return actual.readdir(...args);
    }) as typeof actual.readdir,
    rename: async (from: string, to: string) => {
      if (to.includes(".evicted-")) {
        const step = fake.renames.shift() ?? "ok";
        if (step !== "ok") throw Object.assign(new Error(step), { code: step || undefined });
      }
      return actual.rename(from, to);
    },
  };
});

vi.mock("../../src/infra/debug-log.js", () => ({
  debugLog: (event: Record<string, unknown>) => fake.events.push(event),
}));

/** No git: `config --get` answers "not set" (SHA-1), the rest succeeds. */
const factory = (): GitRunner => async (args) => ({
  stdout: "",
  stderr: "",
  code: args.includes("--get") ? 1 : 0,
});

describe("moving aside a store of the wrong object format", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "omp-format-repair-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each<{
    name: string;
    reads?: string[];
    renames?: string[];
    refs?: string;
    outcome: string;
    attempts: number;
  }>([
    {
      name: "Windows holds it briefly",
      renames: ["EPERM", "EBUSY"],
      outcome: "moved",
      attempts: 3,
    },
    { name: "its config is locked briefly", reads: ["EBUSY"], outcome: "moved", attempts: 2 },
    {
      name: "Windows never lets go",
      renames: Array<string>(9).fill("EACCES"),
      outcome: "EACCES",
      attempts: 5,
    },
    {
      name: "its config stays locked",
      reads: Array<string>(9).fill("EBUSY"),
      outcome: "config-unreadable",
      attempts: 5,
    },
    {
      name: "another launch replaced it between tries",
      reads: ["ok", "replaced"],
      renames: ["EPERM"],
      outcome: "replaced",
      attempts: 2,
    },
    { name: "the rename fails for good", renames: ["ENOSPC"], outcome: "ENOSPC", attempts: 1 },
    { name: "the rename error has no code", renames: [""], outcome: "rename-failed", attempts: 1 },
    // It may hold someone's undo history.
    { name: "its refs cannot be read", refs: "EACCES", outcome: "refs-unreadable", attempts: 0 },
  ])("$name: $outcome after $attempts", async ({ reads, renames, refs, outcome, attempts }) => {
    const commonDir = join(root, "repo", ".git");
    const storeRoot = join(root, "store");
    const storeDir = privateRepositoryPath(storeRoot, commonDir);
    await mkdir(join(storeDir, "refs"), { recursive: true });
    await writeFile(join(storeDir, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(
      join(storeDir, "config"),
      "[extensions]\n\tobjectformat = sha256\n[omp-undo-redo]\n\tcommondir = repo\n",
    );
    Object.assign(fake, {
      reads: reads ?? [],
      renames: renames ?? [],
      refs: refs ?? "",
      configReads: 0,
      events: [],
    });

    const worktree = join(root, "repo");
    await ensureGitSnapshotStore(factory, { worktree, gitDir: commonDir, commonDir }, storeRoot);

    expect(fake.events).toEqual([expect.objectContaining({ outcome, attempts })]);
    const entries = await readdir(dirname(storeDir));
    expect(entries.some((name) => name.includes(".evicted-"))).toBe(outcome === "moved");
  });
});
