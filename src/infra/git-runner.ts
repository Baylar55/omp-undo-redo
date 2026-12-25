import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { GitCommandResult, GitRunner, GitRunOptions } from "../types.js";
import { debugLog } from "./debug-log.js";

const TERMINATION_GRACE_MS = 250;

/** On Windows, spawning a bare name (libuv `search_path`) tries the child's
 *  cwd before PATH, so `taskkill`/`git` would run an exe planted in the
 *  workspace. Both are spawned by absolute path instead. */
const TASKKILL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");

/** libuv's lookup without its cwd step and relative PATH entries: each
 *  absolute PATH directory in order, `git.com` before `git.exe`. Runs only
 *  when the direct git.exe probe failed; not cached, so a moved or
 *  reinstalled git is found again like a bare `spawn("git")` would. */
async function findGitOnPath(env: NodeJS.ProcessEnv): Promise<string | null> {
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  for (const entry of ((pathKey && env[pathKey]) || "").split(";")) {
    const dir = entry.replaceAll('"', "");
    if (!isAbsolute(dir)) continue;
    for (const name of ["git.com", "git.exe"]) {
      const file = join(dir, name);
      if ((await stat(file).catch(() => null))?.isFile()) return file;
    }
  }
  return null;
}

/** Ceiling for any invocation that does not ask for a shorter one. A git child
 *  that never exits (stalled SMB/NFS mount, AV holding a handle, a `.git` lock
 *  contended by a wedged sibling) would otherwise leave its capture promise
 *  unsettled forever, which permanently blocks `/undo`//`redo` ("still being
 *  captured") and makes every later turn skip its capture. Generous on
 *  purpose: a timeout degrades the turn to session-only, so it must only fire
 *  when the child is genuinely wedged, never on a merely slow workspace. */
export const DEFAULT_TIMEOUT_MS = 120_000;

interface GitRunnerDependencies {
  /** Fixed env merged after `process.env` (minus `STRIPPED_ENV`) and before per-invocation
   *  `options.env`, so it overrides the process environment. Used for private
   *  per-workspace repositories where GIT_DIR must be present on every command;
   *  the runner re-exposes it as `runner.env` so callers can detect it. */
  env?: Record<string, string>;
  spawnGit?: typeof spawn;
  terminationGraceMs?: number;
}

/** The real git.exe and the environment Git for Windows' launcher
 *  (`Git\cmd\git.exe`) would hand it. */
type DirectGit = { exe: string; pathPrefix: string; env: Record<string, string> };

/** Variables the launcher sets before starting the real git.exe
 *  (git-wrapper.c: `setup_environment`, `maybe_read_config`). */
const LAUNCHER_ENV = ["PATH", "HOME", "MSYSTEM", "PLINK_PROTOCOL", "MSYS"];

let directGit: Promise<DirectGit | null> | undefined;

/** Inherited variables dropped before every git command.
 *  `git rev-parse --local-env-vars` minus the `-c` config pair: the set git
 *  itself clears before running a command in another repository
 *  (run-command.c `sanitize_repo_env`). Inherited from a hook or a dotfiles
 *  setup they would point every command at a foreign repository and
 *  worktree; this runner picks its repository itself, through cwd or its
 *  fixed `env`. `GIT_CONFIG_PARAMETERS`/`GIT_CONFIG_COUNT` are kept on purpose
 *  (env-supplied `safe.directory` in containers): whoever can set them could
 *  still pass `core.worktree`, but can already set any env of this process.
 *  Plus the global pathspec settings: every pathspec this runner passes spells
 *  its own magic (`:(top)`, `--literal-pathspecs`), which they would rewrite
 *  or reject. Plus the commit identity and dates: they would override the
 *  `-c user.*` identity snapshot commits pass (`tree.ts` `GIT_AUTHOR`), and an
 *  empty name or invalid date fails `commit-tree`. Plus `GIT_DIFF_OPTS`: it
 *  overrides the `-U3` of the restore patch, and `git apply` refuses hunks
 *  without context. */
const STRIPPED_ENV: Record<string, true> = {
  GIT_ALTERNATE_OBJECT_DIRECTORIES: true,
  GIT_CONFIG: true,
  GIT_OBJECT_DIRECTORY: true,
  GIT_DIR: true,
  GIT_WORK_TREE: true,
  GIT_IMPLICIT_WORK_TREE: true,
  GIT_GRAFT_FILE: true,
  GIT_INDEX_FILE: true,
  GIT_NO_REPLACE_OBJECTS: true,
  GIT_REPLACE_REF_BASE: true,
  GIT_PREFIX: true,
  GIT_SHALLOW_FILE: true,
  GIT_COMMON_DIR: true,
  GIT_GLOB_PATHSPECS: true,
  GIT_NOGLOB_PATHSPECS: true,
  GIT_ICASE_PATHSPECS: true,
  GIT_LITERAL_PATHSPECS: true,
  GIT_AUTHOR_NAME: true,
  GIT_AUTHOR_EMAIL: true,
  GIT_AUTHOR_DATE: true,
  GIT_COMMITTER_NAME: true,
  GIT_COMMITTER_EMAIL: true,
  GIT_COMMITTER_DATE: true,
  GIT_DIFF_OPTS: true,
};

/** On Windows `git` on PATH is usually a launcher that starts the real
 *  git.exe, so every invocation costs two processes. One probe through the
 *  launcher learns, via trace2, the environment the real git.exe received;
 *  later invocations start `<exec-path>\git.exe` (the binary git itself runs
 *  for its own subcommands) with that environment. Any surprise in the probe
 *  keeps the launcher. */
async function probeDirectGit(): Promise<DirectGit | null> {
  const probe = await runGit(
    tmpdir(),
    ["--exec-path"],
    {
      env: { GIT_TRACE2_EVENT: "2", GIT_TRACE2_ENV_VARS: LAUNCHER_ENV.join(",") },
      timeoutMs: 10_000,
    },
    {},
    null,
  );
  if (probe.code !== 0 || probe.error) return null;
  const traced = new Map<string, string>();
  for (const line of probe.stderr.split("\n")) {
    try {
      const event = JSON.parse(line) as { event?: unknown; param?: unknown; value?: unknown };
      if (
        event.event === "def_param" &&
        typeof event.param === "string" &&
        typeof event.value === "string"
      ) {
        traced.set(event.param, event.value);
      }
    } catch {
      // Not a trace2 event line.
    }
  }
  // `--exec-path` exits before git prepends its exec-path, so the traced PATH
  // is the launcher's: its own entries, then the inherited PATH.
  const execPath = probe.stdout.trim();
  const path = traced.get("PATH");
  const inherited = process.env.PATH ?? "";
  if (!execPath || path === undefined || !path.endsWith(inherited)) return null;
  const exe = join(execPath, "git.exe");
  if (!(await stat(exe).catch(() => null))?.isFile()) return null;
  const env: Record<string, string> = {};
  for (const name of LAUNCHER_ENV) {
    const value = traced.get(name);
    if (name !== "PATH" && value !== undefined && value !== process.env[name]) env[name] = value;
  }
  return { exe, pathPrefix: path.slice(0, path.length - inherited.length), env };
}

function resolveDirectGit(): Promise<DirectGit | null> {
  directGit ??= process.platform === "win32" ? probeDirectGit() : Promise.resolve(null);
  return directGit;
}

/** Every git invocation goes through `spawn`: it handles the stdin-fed
 *  `update-ref --stdin` batches and, unlike `execFile`, imposes no output
 *  buffer cap on large `for-each-ref`/`status` reads. Output that grows with
 *  the whole tree (`ls-tree -r`) is streamed through `onStdout` instead, and
 *  input that does is piped in through `input`. */
async function runGit(
  cwd: string,
  args: string[],
  options: Parameters<GitRunner>[1],
  dependencies: GitRunnerDependencies,
  direct: DirectGit | null,
): Promise<GitCommandResult> {
  const { promise, resolve } = Promise.withResolvers<GitCommandResult>();
  // Windows env names are case-insensitive.
  const inherited = Object.entries(process.env).filter(
    ([key]) => !Object.hasOwn(STRIPPED_ENV, process.platform === "win32" ? key.toUpperCase() : key),
  );
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(inherited),
    ...direct?.env,
    ...options?.env,
  };
  if (direct) {
    // Windows env names are case-insensitive; extend the existing key
    // (often `Path`) rather than adding a second one.
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = direct.pathPrefix + (env[pathKey] ?? "");
  }
  // An injected spawn is a test double; give it the plain command.
  const command =
    direct?.exe ??
    (process.platform === "win32" && !dependencies.spawnGit ? await findGitOnPath(env) : "git");
  if (command === null) {
    return { stdout: "", stderr: "spawn git ENOENT", code: 1, error: "unavailable" };
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = (dependencies.spawnGit ?? spawn)(command, args, {
      cwd,
      env,
      windowsHide: true,
      // POSIX: lead a new process group for `signalChild`. On Windows
      // `detached` would mean a new console instead.
      detached: process.platform !== "win32",
    });
  } catch (error) {
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : "",
      code: 1,
      error: "unavailable",
    };
  }

  let stdout = "";
  let stderr = "";
  let settled = false;
  let timedOut = false;
  let exited = false;
  let forced = false;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;

  const settle = (result: GitCommandResult) => {
    if (settled) return;
    settled = true;
    clearTimeout(deadlineTimer);
    clearTimeout(graceTimer);
    resolve(timedOut ? { ...result, error: "timeout" } : result);
  };
  /** Destroying the pipes lets Node emit `close` even when a descendant that
   *  survived the kill (hook, alias shell, orphaned real git.exe) still holds
   *  them open; without this a timeout would wait on that descendant forever. */
  const releaseStdio = () => {
    child.stdout.destroy();
    child.stderr.destroy();
  };
  /** POSIX: signals the child's whole process group (`detached`), which
   *  `kill()` alone would leave running: gc's repack keeps writing the store
   *  after gc released `gc.pid`, so the next gc would repack alongside it.
   *  The group outlives its leader, so this still reaches descendants once
   *  git itself has exited. */
  const signalChild = (signal: NodeJS.Signals) => {
    if (process.platform === "win32" || child.pid === undefined) {
      child.kill(signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group is gone (a no-op below), git never led one, or EPERM.
      child.kill(signal);
    }
  };
  const terminate = () => {
    if (settled) return;
    timedOut = true;
    // Kill the tree: the child may be the launcher (Git\cmd\git.exe), which
    // starts the real git.exe with inherited pipes, and git itself may run
    // hooks, alias shells or gc's repack; `kill()` would end only the direct
    // child. /T must walk the tree while that child is alive.
    if (process.platform === "win32" && child.pid !== undefined && !exited) {
      spawn(TASKKILL, ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).once("error", () => {});
    } else {
      signalChild("SIGTERM");
    }
    graceTimer = setTimeout(() => {
      if (settled) return;
      forced = true;
      signalChild("SIGKILL");
      if (exited) releaseStdio();
    }, dependencies.terminationGraceMs ?? TERMINATION_GRACE_MS);
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const onStdout = options?.onStdout;
  child.stdout.on("data", (chunk: string) => {
    if (onStdout) onStdout(chunk);
    else stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", (error: Error) => {
    settle({
      stdout,
      stderr: `${stderr}${error.message}`,
      code: 1,
      error: "unavailable",
    });
  });
  child.once("exit", () => {
    exited = true;
    if (forced) releaseStdio();
  });
  child.once("close", (code: number | null) => {
    // null: a signal ended the child, so its output is partial and the stand-in
    // 1 must not read as "differences". shortcut: a Windows TerminateProcess
    // from outside (Task Manager, `taskkill /F`) exits with a plain 1 and
    // stays indistinguishable.
    settle(
      typeof code === "number"
        ? { stdout, stderr, code }
        : { stdout, stderr, code: 1, error: "killed" },
    );
  });
  child.stdin.on("error", () => {});
  if (options?.input) options.input.pipe(child.stdin);
  else child.stdin.end(options?.stdin);
  deadlineTimer = setTimeout(terminate, Math.max(1, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  return promise;
}

/** Longest stderr kept per debug entry: `add -A` or `apply` can print a
 *  line per file. */
const DEBUG_STDERR_LIMIT = 8192;

export function createGitRunner(cwd: string, dependencies: GitRunnerDependencies = {}): GitRunner {
  const { env } = dependencies;
  const runner: GitRunner = async (args, options) => {
    const merged = { ...env, ...options?.env };
    // Bound to a store's objects, a command must not start the user's auto
    // maintenance (a partial clone's lazy fetch does): it would run against
    // the store's objects with the user's refs. `-c` reaches git's children.
    const fullArgs = merged.GIT_OBJECT_DIRECTORY
      ? ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args]
      : args;
    const started = Date.now();
    const result = await runGit(
      cwd,
      fullArgs,
      { ...options, env: merged },
      dependencies,
      // An injected spawn is a test double; give it the plain command.
      dependencies.spawnGit ? null : await resolveDirectGit(),
    );
    // Never stdin or stdout (snapshot content); the env is only the
    // overrides this extension sets (paths, `LC_ALL`).
    debugLog({
      cwd,
      args: fullArgs,
      env: merged,
      code: result.code,
      error: result.error,
      ms: Date.now() - started,
      stderr: result.stderr.slice(0, DEBUG_STDERR_LIMIT),
    });
    return result;
  };
  runner.cwd = cwd;
  if (env) runner.env = env;
  return runner;
}

/** Every command on a temporary index (`GIT_INDEX_FILE` in its env) runs with
 *  `core.splitIndex=false`: a repository that enables it would otherwise have
 *  git write the shared part of each temp index into the repository's git dir. */
export async function invoke(
  git: GitRunner,
  args: string[],
  options?: Parameters<GitRunner>[1],
): Promise<GitCommandResult> {
  try {
    return await git(
      options?.env?.GIT_INDEX_FILE ? ["-c", "core.splitIndex=false", ...args] : args,
      options,
    );
  } catch {
    return { stdout: "", stderr: "", code: 1, error: "unavailable" };
  }
}

/** `invoke` for a listing that grows with the repository: streamed, never held
 *  whole. `visit` gets its records, each ended by `separator` in the output, as
 *  they complete; some can be empty. */
export async function invokeRecords(
  git: GitRunner,
  args: string[],
  options: GitRunOptions,
  separator: string,
  visit: (records: string[]) => void,
): Promise<GitCommandResult> {
  let partial = "";
  // A chunk may end mid-record.
  const feed = (chunk: string) => {
    const records = (partial + chunk).split(separator);
    partial = records.pop()!;
    visit(records);
  };
  const listed = await invoke(git, args, { ...options, onStdout: feed });
  // A runner that ignores `onStdout` buffers instead; the separator flushes
  // the last record.
  feed(`${listed.stdout}${separator}`);
  return listed;
}

export async function run(
  git: GitRunner,
  args: string[],
  options?: Parameters<GitRunner>[1],
): Promise<boolean> {
  return (await invoke(git, args, options)).code === 0;
}

/** Lines of a command that prints one raw path per line (`rev-parse`,
 *  `config --path`). Only the line terminators are stripped: `trim()` would
 *  also eat a POSIX path's trailing spaces and name a sibling folder. */
export function outputLines(stdout: string): string[] {
  return stdout.replace(/\r?\n$/, "").split(/\r?\n/);
}
