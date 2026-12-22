import { setTimeout as sleep } from "node:timers/promises";

/** Up to `retries` more tries after a failure, each `delayMs(n)` after the
 *  previous one, `n` counting from 0. */
export interface RetrySchedule {
  retries: number;
  delayMs: (n: number) => number;
}

/** Runs `operation` until it resolves. Rethrows its last error once `schedule`
 *  is used up, and any error `retryable` refuses at once. */
export async function withRetry<T>(
  operation: () => Promise<T>,
  schedule: RetrySchedule,
  retryable: (error: NodeJS.ErrnoException) => boolean = () => true,
): Promise<T> {
  for (let failures = 0; ; failures += 1) {
    try {
      return await operation();
    } catch (error) {
      if (failures >= schedule.retries || !retryable(error as NodeJS.ErrnoException)) throw error;
      await sleep(schedule.delayMs(failures));
    }
  }
}

/** True when `ms` elapsed before `promise` settled. The promise keeps running;
 *  callers use this only to stop waiting, never to abandon the work. */
export async function timedOutAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), Math.max(1, ms));
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.then(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function track(
  operation: () => Promise<unknown>,
  operations: Set<Promise<void>>,
): Promise<void> {
  const { promise: tracked, resolve, reject } = Promise.withResolvers<void>();
  operations.add(tracked);
  void (async () => {
    try {
      await operation();
      resolve();
    } catch (error) {
      reject(error);
    } finally {
      operations.delete(tracked);
    }
  })();
  return tracked;
}
