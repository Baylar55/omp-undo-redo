import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { storeRootDirectory } from "./paths.js";

/** `OMP_UNDO_REDO_DEBUG=1`: appends `entry` (plus time and pid) to
 *  `<storeRoot>/debug.log` as one JSON line. Not under a snapshot store: the
 *  store's own setup is one of the failures worth logging. Synchronous, so a
 *  process that dies right after a failure still leaves its last lines, and
 *  lines keep their order; the cost is paid only while debugging. Every
 *  error is ignored: logging must never fail what it observes.
 *  ponytail: unbounded while enabled; add rotation if anyone leaves it on. */
export function debugLog(entry: Record<string, unknown>): void {
  if (process.env.OMP_UNDO_REDO_DEBUG !== "1") return;
  try {
    const root = storeRootDirectory();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const line = { time: new Date().toISOString(), pid: process.pid, ...entry };
    appendFileSync(join(root, "debug.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // Diagnostics only.
  }
}

/** Logs `error`, stack included, where the user is told only what it led to.
 *  `event` is kebab-case. `details`: what it happened to, as paths and names,
 *  never file contents. */
export function logFailure(event: string, error: unknown, details?: Record<string, unknown>): void {
  debugLog({
    event,
    ...details,
    error: error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
}

/** For background work nobody awaits: its error goes to stderr and the debug
 *  log instead of escaping as an unhandled rejection. */
export function reportFailure(event: string, error: unknown): void {
  // eslint-disable-next-line no-console
  console.error(`[omp-undo-redo] ${event}`, error);
  logFailure(event, error);
}
