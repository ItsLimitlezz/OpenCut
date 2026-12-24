// Runs one of the tools behind speech recognition. Nothing here knows the service, because
// recognition runs in a worker process of its own.
import { basename } from 'node:path';
import { spawnMediaProcess } from '../media-process.ts';

export type SpeechErrorCode =
  | 'no_audio'
  | 'unreadable_media'
  | 'model_missing'
  | 'unknown_language'
  | 'recognition_failed'
  | 'timeout';

export class SpeechError extends Error {
  readonly code: SpeechErrorCode;
  constructor(code: SpeechErrorCode, message: string) {
    super(message);
    this.name = 'SpeechError';
    this.code = code;
  }
}

/** A tool this quiet hangs. Speech detection prints nothing until its end, minutes into long audio. */
const STALL_MS = 60 * 60_000;
/** Enough for the usage text of whisper-cli, which follows the reason why it refused its arguments. */
const STDERR_KEPT = 20_000;

/**
 * Resolves with the tool's standard output. After an abort it rejects with the signal's reason,
 * and only once the tool is gone, so that the caller can delete the files it was writing.
 */
export async function runSpeechTool(command: string, args: string[], options: {
  readonly signal: AbortSignal;
  /** Gets the last part of standard error whenever it grows. */
  readonly onStderr?: (tail: string) => void;
  /** The code of the error when the tool itself reports a failure. */
  readonly failure?: SpeechErrorCode;
  readonly stallMs?: number;
}): Promise<string> {
  const { signal, onStderr, failure = 'recognition_failed', stallMs = STALL_MS } = options;
  signal.throwIfAborted();
  const tool = basename(command);
  const child = spawnMediaProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => { child.kill('SIGKILL'); };
  let stalled = false;
  const stall = setTimeout(() => { stalled = true; kill(); }, stallMs);
  signal.addEventListener('abort', kill, { once: true });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    stall.refresh();
    stdout += text;
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stall.refresh();
    stderr = (stderr + text).slice(-STDERR_KEPT);
    onStderr?.(stderr);
  });
  try {
    const { promise, resolve, reject } = Promise.withResolvers<{ code: number | null; killedBy: string | null }>();
    child.once('error', reject);
    child.once('close', (code, killedBy) => resolve({ code, killedBy }));
    const { code, killedBy } = await promise.catch((error: NodeJS.ErrnoException) => {
      throw new SpeechError('recognition_failed',
        `${tool} did not start (${error.code}). Run occ doctor on the server to see what is missing.`);
    });
    signal.throwIfAborted();
    if (stalled) {
      throw new SpeechError('timeout', `${tool} made no progress for ${Math.round(stallMs / 60_000)} minutes and was stopped. `
        + 'Try again when the server is less busy.');
    }
    if (killedBy === 'SIGKILL') {
      throw new SpeechError('recognition_failed', `${tool} was stopped by SIGKILL. `
        + 'The server probably ran out of memory: free some, or choose a smaller speech model.');
    }
    if (code !== 0) throw new SpeechError(failure, `${tool} failed (${code ?? killedBy}): ${stderr.trim().slice(-600)}`);
    return stdout;
  } finally {
    clearTimeout(stall);
    signal.removeEventListener('abort', kill);
  }
}
