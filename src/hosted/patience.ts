import { OperationError } from './headlessClient';

const FIRST_PAUSE_MS = 1000;
const LONGEST_PAUSE_MS = 30_000;

/** The network is gone, or the server or the proxy before it is not ready. Any other answer is final. */
export function isPassing(error: unknown): boolean {
  if (error instanceof OperationError) return error.code === 'offline' || error.code === 'unavailable';
  return error instanceof DOMException && error.name === 'TimeoutError';
}

export interface Patience {
  /** Waits longer each time, but no longer than until the network is back. */
  pause(): Promise<void>;
  /** Runs `work` until the server answers it. Only for what may arrive twice. */
  until<T>(work: () => Promise<T>): Promise<T>;
}

export function createPatience(
  signal?: AbortSignal,
  onWaiting?: (waiting: boolean) => void,
  firstPauseMs = FIRST_PAUSE_MS,
): Patience {
  let next = firstPauseMs;
  const pause = async () => {
    onWaiting?.(true);
    await new Promise<void>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        globalThis.removeEventListener?.('online', settle);
        signal?.removeEventListener('abort', settle);
        if (signal?.aborted) reject(signal.reason);
        else resolve();
      };
      const timer = setTimeout(settle, next);
      globalThis.addEventListener?.('online', settle);
      signal?.addEventListener('abort', settle);
      if (signal?.aborted) settle();
    });
    next = Math.min(LONGEST_PAUSE_MS, next * 2);
  };
  return {
    pause,
    async until(work) {
      for (;;) {
        signal?.throwIfAborted();
        try {
          const result = await work();
          next = firstPauseMs;
          onWaiting?.(false);
          return result;
        } catch (error) {
          signal?.throwIfAborted();
          if (!isPassing(error)) throw error;
          await pause();
        }
      }
    },
  };
}

/** For a question that is answered quickly, so that a dead connection does not count as waiting. */
export function within(milliseconds: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
