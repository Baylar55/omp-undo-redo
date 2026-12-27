import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDirWithRetry, renameWithRetry } from "../../infra/fs.js";
import { localRuntimeScope, localStoreHost } from "../host-identity.js";

/** Past this age a lock is debris whatever its pid says (recycled, or another
 *  machine's): twice the hour a full gc's capped steps can add up to. */
const MAX_HOLD_MS = 2 * 60 * 60 * 1000;

/** The lock: a directory with one file in it, named by its holder's random id.
 *  Taking it renames a prepared directory here, which fails while this one has
 *  a file in it. Everything is deleted by a name only one holder ever had, or
 *  by `rmdir`, which fails on a directory in use, so no delete, however late,
 *  can hit another holder's lock.
 *
 *  In a directory `git init` always makes, and not in `omp-undo-redo/`: taking
 *  and releasing the lock there would read as store activity (`lastActivityMs`)
 *  and keep an abandoned store from ever being evicted. */
export function maintenanceLockPath(storeDir: string): string {
  return join(storeDir, "objects", "info", "omp-undo-redo-maintenance.lock");
}

/** Runs `work` as the only maintenance of `storeDir` on any process or
 *  extension copy; false, without running it, when another one holds the
 *  store or the lock fails (but see `enter` for a full disk). Never waits: a
 *  full gc can run for an hour. A holder that died is replaced at once if it
 *  ran in this process table, else once its lock is MAX_HOLD_MS old. Captures
 *  and ref deletions do not take the lock, and versions before it do not know
 *  it, so `work` must stay safe beside those.
 *  shortcut: a holder asleep past MAX_HOLD_MS loses the lock and its work then
 *  overlaps the next one, as before the lock; refresh the mtime while holding
 *  it if that is ever seen. */
export async function withStoreLock(storeDir: string, work: () => Promise<void>): Promise<boolean> {
  const path = maintenanceLockPath(storeDir);
  const id = randomUUID();
  const claim = `${path}.${id}`;
  try {
    if (!(await enter(path, claim, id))) return false;
    await work();
    return true;
  } finally {
    // shortcut: a process killed before its claim is renamed leaves it behind,
    // a few bytes; sweep claims past MAX_HOLD_MS if they ever add up.
    await removeDirWithRetry(claim);
    await removeDirWithRetry(join(path, id));
    await rmdir(path).catch(() => undefined);
  }
}

/** False when another holder has the lock at `path`, or it cannot be had. */
async function enter(path: string, claim: string, id: string): Promise<boolean> {
  const holder = JSON.stringify({ pid: process.pid, processTable: await localProcessTable() });
  // Read off the claim, by the clock that stamps every lock here: a file
  // server's can be hours off this machine's.
  let now: number | null = null;
  try {
    await mkdir(claim, { mode: 0o700 });
    await writeFile(join(claim, id), holder, { mode: 0o600 });
    now = (await stat(join(claim, id))).mtimeMs;
  } catch (error) {
    // Skipping would never end where maintenance is the way out: a full disk
    // or quota, which gc and eviction free, and a store abandoned before it
    // had an `objects/info`, which eviction removes. These go without a lock,
    // though not beside a holder that has one.
    const { code = "" } = error as NodeJS.ErrnoException;
    if (!["ENOSPC", "EDQUOT", "ENOENT"].includes(code)) return false;
  }
  if (!(await vacate(path, now))) return false;
  if (now === null) return true;
  return renameWithRetry(claim, path).then(
    () => true,
    () => false,
  );
}

/** Clears `path` of holders that are gone; false when one is not. */
async function vacate(path: string, now: number | null): Promise<boolean> {
  for (const name of await readdir(path).catch(() => [] as string[])) {
    const holder = join(path, name);
    if (!(await isGone(holder, now))) return false;
    await removeDirWithRetry(holder);
  }
  // Windows renames nothing onto a directory, not even an empty one.
  await rmdir(path).catch(() => undefined);
  return true;
}

async function isGone(path: string, now: number | null): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(path);
    // Absolute: once a clock that ran ahead is set back, a lock it stamped
    // must not hold the store until that future date.
    if (now !== null && Math.abs(now - mtimeMs) > MAX_HOLD_MS) return true;
    const holder = JSON.parse(await readFile(path, "utf8")) as {
      pid: number;
      processTable: string | null;
    } | null;
    const table = await localProcessTable();
    if (table === null || holder?.processTable !== table) return false;
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    // No such process, or released meanwhile. Anything else (an unreadable
    // file) proves nothing, so it holds the store until it ages out.
    const { code } = error as NodeJS.ErrnoException;
    return code === "ESRCH" || code === "ENOENT";
  }
}

/** Which processes a pid can be probed against: this machine, boot and PID
 *  namespace. The scope alone is not enough: boot IDs of two Windows machines
 *  sharing a store root can be equal. Null when unknown. */
async function localProcessTable(): Promise<string | null> {
  const [host, scope] = await Promise.all([localStoreHost(), localRuntimeScope()]);
  return host && scope ? `${host}:${scope}` : null;
}
