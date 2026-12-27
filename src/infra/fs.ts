import { rename, rm, stat, writeFile, mkdir, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { withRetry } from "./async.js";
import type { RetrySchedule } from "./async.js";
import { logFailure } from "./debug-log.js";

/** Whether `path` can be stat'ed: false for a missing one and for any error
 *  that hides it. */
export function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** Write so readers never observe a partial file: write `temporary`, then
 *  rename it over `path`. Throws on failure; the temp never leaks. */
export async function writeFileAtomic(
  path: string,
  temporary: string,
  contents: string,
): Promise<void> {
  try {
    await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
    await renameWithRetry(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Write JSON so readers never see a partial document. */
export async function writeJsonAtomic(
  directory: string,
  path: string,
  value: unknown,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(
    path,
    join(directory, `.${basename(path)}.${randomUUID()}.tmp`),
    JSON.stringify(value),
  );
}

export async function writeExclusive(path: string, contents: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.close();
    return true;
  } catch (error) {
    logFailure("exclusive-write-failed", error, { path });
    await handle?.close().catch(() => undefined);
    return false;
  }
}

/** Delay between repeated filesystem attempts, riding out short flaps such
 *  as a handle (a git child, an antivirus scan, a reader) that Windows holds
 *  open for a moment. */
export const RETRY_DELAY_MS = 200;

/** For an operation Windows refuses while another handle is open (`heldOpen`). */
export const HELD_OPEN_RETRY: RetrySchedule = { retries: 4, delayMs: () => RETRY_DELAY_MS };

export function heldOpen(error: NodeJS.ErrnoException): boolean {
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
}

/** Best-effort recursive remove. Not `rm`'s `maxRetries`: Bun, which runs OMP
 *  extensions, ignores it and fails on the first EBUSY/EPERM. */
export async function removeDirWithRetry(path: string): Promise<void> {
  await withRetry(() => rm(path, { recursive: true, force: true }), HELD_OPEN_RETRY).catch(
    () => undefined,
  );
}

/** Rename, retried while Windows refuses it because another handle (an
 *  antivirus scan, a reader) is open on `from`, on `to`, or inside them. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  await withRetry(() => rename(from, to), HELD_OPEN_RETRY, heldOpen);
}
