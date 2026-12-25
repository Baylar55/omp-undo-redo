import { readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CwdGitRunnerFactory, GitRepository } from "../../types.js";
import { logFailure } from "../../infra/debug-log.js";
import { pathExists } from "../../infra/fs.js";
import { borrowsObjects, isPartialClone, storeEnv } from "../git-store.js";
import { gcPendingPath } from "../refs.js";
import { storeHasRefs } from "../setup.js";
import { pinStoreObjects } from "../pinning.js";
import { withStoreLock } from "./lock.js";

/** Repacking a large snapshot repo legitimately outruns the runner's
 *  default per-child deadline, so gc gets its own ceiling: long enough that
 *  a real gc always finishes, short enough that a wedged child cannot hold
 *  a tracked operation (and with it the eviction sweep) forever. */
const PRIVATE_GC_TIMEOUT_MS = 15 * 60 * 1000;

/** gc prune window, for every trigger (retention sweep, capture threshold,
 *  shutdown). A store is shared by every OMP process in the same workspace
 *  (Private-Git: keyed only by sha256(cwd); Git mode: by the repository), and
 *  another process may be mid-capture, writing objects no ref reaches yet.
 *  `--prune=now` would delete them, and no in-process check can see other
 *  processes. Expired objects are days old, so an hour loses nothing. */
const PRIVATE_SWEEP_PRUNE = "1.hour.ago";

/** `-c` args for the gc of a partial clone's store, whose snapshots name files
 *  the clone never downloaded (`writeTree`). Git repacks past those only when
 *  a remote promises them, and 2.36 to 2.38 not while writing a bitmap. */
const PARTIAL_CLONE_GC = [
  "-c",
  "remote.omp-undo-redo.promisor=true",
  "-c",
  "repack.writeBitmaps=false",
];

/** Fixed-name files whose leftovers fail later git commands in a store:
 *  `packed-refs.lock` every ref deletion, `packed-refs.new` that of packed
 *  refs, `gc.pid.lock` every gc before it frees anything, `commit-graph.lock`
 *  every gc at its last step, so its `gc-pending` claim is never dropped. */
const GIT_LOCKS = [
  "packed-refs.lock",
  "packed-refs.new",
  "gc.pid.lock",
  join("objects", "info", "commit-graph.lock"),
];

/** Deletes what a killed git (one past its timeout, or on Windows dying with
 *  the terminal) left locked: `GIT_LOCKS` and any `<ref>.lock`, which fails
 *  the deletion of its ref and so its session's expiry. Git never removes
 *  them, so refs and objects would grow without limit. A live holder keeps
 *  one for seconds; one older than twice the gc ceiling is debris, deleted
 *  like setup's stale `config.lock`.
 *  shortcut: aged by this machine's clock, so on a shared store whose file
 *  server is over 30 minutes off it, a live lock could go; ask the store's
 *  clock, as `withStoreLock` does, if such a setup is ever seen. */
export async function removeStaleGitLocks(storeDir: string): Promise<void> {
  // A directory git removes mid-listing fails it all; the next sweep retries.
  const refs = await readdir(join(storeDir, "refs"), { recursive: true }).catch(
    () => [] as string[],
  );
  // No ref can be named `*.lock`: git refuses it.
  const refLocks = refs.filter((name) => name.endsWith(".lock")).map((name) => join("refs", name));
  const cutoff = Date.now() - 2 * PRIVATE_GC_TIMEOUT_MS;
  await Promise.all(
    [...GIT_LOCKS, ...refLocks].map(async (name) => {
      const lock = join(storeDir, name);
      const info = await stat(lock).catch(() => null);
      if (info && info.mtimeMs < cutoff) await rm(lock, { force: true }).catch(() => undefined);
    }),
  );
}

/** Deletes loose objects a power cut left empty. Even one no ref reaches fails
 *  every prune and gc, so the store would never shrink again. Git gives an
 *  object its name only once it is written: an empty one is never in flight.
 *  shortcut: an object damaged but not empty still blocks the gc; delete what
 *  `git fsck` names if that is ever seen. */
async function removeEmptyObjects(storeDir: string): Promise<void> {
  const objects = join(storeDir, "objects");
  const names = await readdir(objects, { recursive: true }).catch(() => [] as string[]);
  await Promise.all(
    names.map(async (name) => {
      if (!/^[0-9a-f]{2}[\\/](?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(name)) return;
      const object = join(objects, name);
      const info = await stat(object).catch(() => null);
      if (info?.size === 0) await rm(object, { force: true }).catch(() => undefined);
    }),
  );
}

/** Best-effort `git prune` + `git gc` over a snapshot store. Runs outside
 *  the handler deadline accounting (never awaited by a handler) so a slow
 *  gc can never hit the host's timeout. The prune drops unreferenced
 *  objects: expiring sessions would otherwise leave recoverable file
 *  content behind indefinitely. */
async function runPrivateGc(
  repository: GitRepository,
  gitRunnerFactory: CwdGitRunnerFactory,
): Promise<void> {
  // Claimed before gc reads the refs: a deletion during this gc marks the
  // store anew, and only a gc that finished drops the claim, so one cut
  // short by a failure, its ceiling or the process exit leaves it for the
  // next boot's sweep (`storeNeedsGc`). An existing claim (a killed gc, or one
  // still run by an earlier version, which takes no store lock) is never
  // overwritten: that gc may drop it after missing this mark's deletion, so
  // the mark stays and costs at most one extra gc.
  const mark = gcPendingPath(repository.storeDir);
  const claim = `${mark}.running`;
  try {
    if (!(await pathExists(claim))) {
      await rename(mark, claim).catch(() => undefined);
    }
    // Run from a neutral cwd so a slow gc never holds a handle on either the
    // user's workspace or the snapshot repo itself (Windows keeps a child's
    // cwd handle until it exits, which would race teardown rms and the
    // eviction sweep). GIT_DIR is set, so the repo operations work anywhere;
    // a Git store also needs the objects it borrows to walk its snapshots.
    const git = gitRunnerFactory(tmpdir(), storeEnv(repository));
    await removeEmptyObjects(repository.storeDir);
    // Git mode: the prune and gc below would drop the store's copies of
    // objects the user's repository also holds.
    await pinStoreObjects(git, repository, PRIVATE_GC_TIMEOUT_MS);
    // gc prunes only after its repack. A repack that outruns the ceiling (or
    // on Windows dies with the terminal) is killed with its whole tree, so its
    // prune never runs: expired snapshots stay on disk and every attempt leaves
    // a multi-GB `tmp_pack_*` behind (#101). The same prune run alone needs
    // no repack, and also deletes `tmp_*` leftovers past the window.
    const pruned = await git(["prune", `--expire=${PRIVATE_SWEEP_PRUNE}`], {
      timeoutMs: PRIVATE_GC_TIMEOUT_MS,
    });
    // gc would rerun the same prune and fail the same way.
    if (pruned.error) return;
    const partial =
      borrowsObjects(repository) &&
      (await isPartialClone(gitRunnerFactory(tmpdir(), { GIT_DIR: repository.commonDir })));
    const gc = await git(
      [...(partial ? PARTIAL_CLONE_GC : []), "gc", `--prune=${PRIVATE_SWEEP_PRUNE}`],
      { timeoutMs: PRIVATE_GC_TIMEOUT_MS, env: { GIT_NO_LAZY_FETCH: "1" } },
    );
    if (gc.code === 0 && !gc.error) await rm(claim, { force: true });
  } catch (error) {
    // Best-effort: a failed gc leaves more work for the next trigger.
    logFailure("gc-failed", error, { storeDir: repository.storeDir });
  }
}

/** Maintenance for the capture-driven triggers (capture threshold,
 *  shutdown). A full gc rewrites the whole store, so running one per 20
 *  captures made its cost grow with the store. Captures only add objects;
 *  garbage from ref deletions is the `gc-pending` mark's, which the next
 *  boot sweep's full gc reclaims. So these triggers repack only once git's
 *  own `gc --auto` limits say so. A private store lets git decide: it packs
 *  just the loose objects, and rewrites every pack only past the pack
 *  limit. A Git-mode store cannot run `gc --auto`: any repack there may
 *  drop its copies of borrowed objects unless `pinStoreObjects` ran first,
 *  so it gets the full pinned gc, once it crosses the same limits. */
export async function runCaptureGc(
  repository: GitRepository,
  gitRunnerFactory: CwdGitRunnerFactory,
): Promise<void> {
  try {
    if (borrowsObjects(repository)) {
      if (await storeExceedsAutoGcLimits(repository.storeDir))
        await runPrivateGc(repository, gitRunnerFactory);
      return;
    }
    // Neutral cwd: see `runPrivateGc`. Not detached: a gc running past its
    // queue entry would escape the eviction guard and the serial queue.
    // Limits pinned: a user's global `gc.auto=0` would otherwise leave the
    // store's loose objects unpacked for good, and the Git-mode gate uses
    // the same numbers.
    await gitRunnerFactory(tmpdir(), storeEnv(repository))(
      [
        "-c",
        "gc.autoDetach=false",
        "-c",
        `gc.auto=${GC_AUTO_LOOSE_OBJECTS}`,
        "-c",
        `gc.autoPackLimit=${GC_AUTO_PACK_LIMIT}`,
        "gc",
        "--auto",
        "--quiet",
        `--prune=${PRIVATE_SWEEP_PRUNE}`,
      ],
      { timeoutMs: PRIVATE_GC_TIMEOUT_MS },
    );
  } catch (error) {
    // Best-effort, like `runPrivateGc`.
    logFailure("gc-failed", error, { storeDir: repository.storeDir });
  }
}

/** git's defaults for `gc --auto`: loose objects past which it packs them,
 *  and packs (without a `.keep`) at which it repacks them all. */
const GC_AUTO_LOOSE_OBJECTS = 6700;

const GC_AUTO_PACK_LIMIT = 50;

/** git's `gc --auto` test: more than GC_AUTO_LOOSE_OBJECTS loose objects,
 *  estimated as git does from fan-out `17` alone, or GC_AUTO_PACK_LIMIT
 *  packs without a `.keep`. */
async function storeExceedsAutoGcLimits(storeDir: string): Promise<boolean> {
  const objects = join(storeDir, "objects");
  const names = await readdir(join(objects, "pack")).catch(() => [] as string[]);
  const kept = new Set(names.filter((name) => name.endsWith(".keep")));
  const packs = names.filter(
    (name) => name.endsWith(".pack") && !kept.has(`${name.slice(0, -".pack".length)}.keep`),
  );
  if (packs.length >= GC_AUTO_PACK_LIMIT) return true;
  const loose = await readdir(join(objects, "17")).catch(() => [] as string[]);
  // SHA-1 or SHA-256 object names, minus their two-digit fan-out.
  const looseObjects = loose.filter((name) => /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(name));
  return looseObjects.length > Math.ceil(GC_AUTO_LOOSE_OBJECTS / 256);
}

/** Whether a store holds garbage only a gc reclaims. Packed objects a
 *  deleted ref orphaned outlive `git prune`, and every in-process trigger
 *  (capture threshold, shutdown, expiry) dies with the process, so the
 *  sweep checks durable evidence instead: a deletion's `gc-pending` mark,
 *  the claim of a gc that never finished, a cruft pack (`.mtimes`: objects
 *  an earlier gc kept inside its prune window), or objects no ref can reach
 *  at all (stores orphaned before the mark existed). */
export async function storeNeedsGc(storeDir: string): Promise<boolean> {
  const mark = gcPendingPath(storeDir);
  if ((await pathExists(mark)) || (await pathExists(`${mark}.running`))) return true;
  const objects = join(storeDir, "objects");
  const packs = await readdir(join(objects, "pack")).catch(() => [] as string[]);
  if (packs.some((name) => name.endsWith(".mtimes"))) return true;
  // Unreadable refs read as "has refs": never gc on a guess.
  if (await storeHasRefs(storeDir).catch(() => true)) return false;
  if (packs.some((name) => name.endsWith(".pack"))) return true;
  const fanouts = await readdir(objects).catch(() => [] as string[]);
  return fanouts.some((name) => /^[0-9a-f]{2}$/.test(name));
}

// Snapshot-store housekeeping: captures between maintenance checks (per
// store) and the threshold that triggers one (`runCaptureGc`). Every store
// is the extension's own (`storeDir` never names the user's `.git`), so gc
// can never touch a user repository.
const PRIVATE_GC_AFTER_CAPTURES = 20;

/** This extension copy's gc queue. Every trigger (retention sweep, capture
 *  threshold, shutdown) routes through `schedule`, so a copy runs at most
 *  one repack at a time: a boot sweep over many expired stores would
 *  otherwise start one full `git gc` per store at once. Not process-wide:
 *  OMP binds a copy per in-process session, but subagent copies never
 *  capture or expire (`servesMainSession`), so only main sessions' copies
 *  (one, or one per ACP session) feed a queue. Other copies and processes are
 *  kept off a store by its lock (`withStoreLock`), so whatever runs through
 *  here is the only maintenance of that store. A job must swallow its own
 *  failures, as `runPrivateGc` and `runCaptureGc` do: callers do not await it,
 *  and an unhandled rejection ends the host. One that rejects anyway does not
 *  stall the queue. */
export class GcQueue {
  private tail: Promise<void> = Promise.resolve();
  private readonly capturesSinceGc = new Map<string, number>();

  constructor(private readonly gitRunnerFactory: CwdGitRunnerFactory) {}

  /** Queues `run` (default: the full `runPrivateGc`) over `repository`
   *  behind every gc already scheduled. Resolves true once this one has run,
   *  false when it was skipped: another process maintains the store, or its
   *  lock failed. */
  schedule(
    repository: GitRepository,
    run: (
      repository: GitRepository,
      gitRunnerFactory: CwdGitRunnerFactory,
    ) => Promise<void> = runPrivateGc,
  ): Promise<boolean> {
    const ran = this.tail.then(() =>
      withStoreLock(repository.storeDir, () => run(repository, this.gitRunnerFactory)),
    );
    this.tail = ran.then(
      () => undefined,
      () => undefined,
    );
    return ran;
  }

  /** Counts a capture into the store keyed `key`. True when the caller must
   *  schedule `runCaptureGc` now; `othersInFlight` is true while more than
   *  one capture is in flight. */
  countCapture(key: string, othersInFlight: boolean): boolean {
    const count = (this.capturesSinceGc.get(key) ?? 0) + 1;
    if (count >= PRIVATE_GC_AFTER_CAPTURES) {
      this.capturesSinceGc.delete(key);
      // The current capture's git work is done (this runs after its
      // snapshot); only defer when another session's capture is still
      // mid-flight, to avoid repacking under it. The counter reset
      // above prevents gc runs from stacking.
      if (!othersInFlight) return true;
      this.capturesSinceGc.set(key, PRIVATE_GC_AFTER_CAPTURES - 1);
      return false;
    }
    this.capturesSinceGc.set(key, count);
    return false;
  }

  /** For shutdown: true if `key` counted captures since its last gc; clears it. */
  takeCounted(key: string): boolean {
    if (!this.capturesSinceGc.has(key)) return false;
    this.capturesSinceGc.delete(key);
    return true;
  }
}
