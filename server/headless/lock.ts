// In-process turns. The store already refuses a stale commit; taking turns means
// two callers with the same revision get "applied" and "stale_revision", in that
// order, instead of a race for the project's edit lease.
import { ApiError } from './contract.ts';

const LOCK_WAIT_MS = 20_000;
const tails = new Map<string, Promise<void>>();

/**
 * Run `work` after everything queued under `key` earlier. Not reentrant: work must
 * not take the same key again. Gives up with project_busy after LOCK_WAIT_MS.
 */
export async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const turn = Promise.withResolvers<void>();
  // Follows `previous` as well, so giving up early cannot let the next caller overlap it.
  const tail = previous.then(() => turn.promise);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      previous,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ApiError('project_busy', 'Another change is still running. Try again shortly.')),
          LOCK_WAIT_MS,
        );
      }),
    ]);
    clearTimeout(timer);
    return await work();
  } finally {
    turn.resolve();
  }
}

/** Taken by transaction.ts around every project write. */
export function withProjectLock<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  return withLock(`project:${projectId}`, work);
}
