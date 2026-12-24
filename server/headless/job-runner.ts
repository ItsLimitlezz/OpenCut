// Runs one attempt of a job in a process of its own, so that a crash or a full memory
// ends the attempt and not the service.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { getKey, KEY_NAMES, NON_SECRET_NAMES } from '../keystore.ts';
import { type JobLimits, watchLimits } from './job-limits.ts';
import { ATTEMPT_ENV, killProcesses } from './job-processes.ts';
import { inputPath, type Job, type JobError, type JobProgress, type PaidRequest } from './job-record.ts';
import { logOutput } from './service-log.ts';

/** scripts/build-cli.mjs gives every build an id. Sources have none. */
export const BUILD_ID = process.env.OCC_BUILD_ID;

export interface StartMessage {
  readonly kind: string;
  readonly inputPath: string;
  readonly folder: string;
  readonly tempDir: string;
  readonly paid?: PaidRequest;
  readonly buildId?: string;
}
/** The answer to a paid message: whether it is on disk. */
export interface StoredMessage { readonly stored: boolean }
export type WorkerMessage = { readonly progress: JobProgress } | { readonly paid: PaidRequest };

export interface Attempt {
  /** Already counts this attempt and has its temporary folder. */
  readonly job: Job;
  /** Empty. The worker leaves its result here: see readResult(). */
  readonly folder: string;
  readonly env: NodeJS.ProcessEnv;
  readonly limits: JobLimits;
  /** Kills the worker. */
  readonly signal: AbortSignal;
  onProgress(progress: JobProgress): void;
  /** Rejects when it could not be stored. The worker then does not send the request. */
  onPaid(paid: PaidRequest): Promise<void>;
}

export interface AttemptEnd {
  /** Set when the worker was stopped because it went beyond this limit. */
  readonly limit?: JobError;
  /** How the process ended, for the log. */
  readonly exit: string;
}

// The bundle has the service in one file, with the worker beside it.
const WORKER = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './job-worker.ts' : './job-worker.mjs', import.meta.url));

function workerEnvironment(job: Job, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, MEDIA_DIR: getKey('MEDIA_DIR') };
  for (const name of KEY_NAMES) if (!NON_SECRET_NAMES.has(name)) delete env[name];
  delete env.OPENCHATCUT_MCP_TOKEN;
  return { ...env, ...extra, [ATTEMPT_ENV]: job.tempDir };
}

/** Resolves once the worker and everything it started are gone. Whether there is a result, readResult() knows. */
export async function runAttempt({ job, folder, env, limits, signal, onProgress, onPaid }: Attempt): Promise<AttemptEnd> {
  const tempDir = job.tempDir!;
  signal.throwIfAborted();
  const child = fork(WORKER, [], {
    env: workerEnvironment(job, env),
    // Ctrl+C in the terminal of the service must reach the service alone, which then decides.
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  for (const output of [child.stdout!, child.stderr!]) logOutput(output, `[job ${job.id}]`);
  let killing: NodeJS.Timeout | undefined;
  const kill = () => {
    if (child.connected) child.disconnect(); // The worker takes that as an order to end at once.
    killing ??= setTimeout(() => child.kill('SIGKILL'), 1000);
  };
  let limit: JobError | undefined;
  const watch = watchLimits(tempDir, limits, (error) => {
    limit = error;
    kill();
  });
  signal.addEventListener('abort', kill, { once: true });
  child.on('message', (message: WorkerMessage) => {
    if ('progress' in message) {
      watch.heard(message.progress.phase);
      onProgress(message.progress);
      return;
    }
    const answer = (stored: boolean) => { if (child.connected) child.send({ stored } satisfies StoredMessage, () => undefined); };
    onPaid(message.paid).then(() => answer(true), () => answer(false));
  });
  // Both: what the worker said last can arrive after its end.
  const ended = Promise.all([once(child, 'exit'), once(child, 'disconnect')]);
  const { kind, paid } = job;
  child.send({ kind, inputPath: inputPath(job), folder, tempDir, paid, buildId: BUILD_ID } satisfies StartMessage, () => undefined);
  try {
    const [[code, signalName]] = await ended;
    return { limit, exit: signalName ?? `exit code ${code}` };
  } finally {
    clearTimeout(killing);
    watch.stop();
    signal.removeEventListener('abort', kill);
    await killProcesses(tempDir);
  }
}
