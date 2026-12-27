// Work that outlives its request. This file is the supervisor: it queues jobs, runs each attempt in a
// worker, keeps the record that clients see and decides how a job goes on after a crash.
// What a job does is up to its kind, see job-kinds.ts.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { acquireExportPermit } from '../plugins/export-runtime.ts';
import { TaskLimiter } from '../task-limiter.ts';
import { actorOf, ApiError, OPERATOR, serviceStopping, type Principal } from './contract.ts';
import { storageFailure, toApiError } from './dispatch.ts';
import { JOB_KINDS, type JobKind } from './job-kinds.ts';
import { killProcesses } from './job-processes.ts';
import {
  attemptFolder,
  inputStore,
  isFinished,
  type Job,
  jobFolder,
  jobStore,
  type Outcome,
  readResult,
  removeAttempts,
  removeWork,
  requeued,
} from './job-record.ts';
import { runAttempt } from './job-runner.ts';
import { withLock } from './lock.ts';
import { removeLeftover, removeUnrecordedFiles } from './records.ts';

/** Unfinished jobs. The service keeps the frozen input of each on disk and goes on with all of them after a restart. */
export const MAX_UNFINISHED = { project: 20, library: 50 };
const KEEP_FINISHED = 200;
const MAX_INTERRUPTIONS = 3;
const SAVE_PROGRESS_MS = 5_000;
const CANCEL_WAIT_MS = 15_000;
const STOP_WAIT_MS = 5_000;
const RESUME_WAIT_MS = 5_000;
const SPACE_WAIT_MS = 5_000;

const analysisLimiter = new TaskLimiter(1);
/** They mostly wait for somebody else's server. */
const providerLimiter = new TaskLimiter(4);
/** Renders wait in one queue with the exports of the operator's MCP tools. */
const LANES: Record<JobKind['lane'], typeof acquireExportPermit> = {
  render: acquireExportPermit,
  analysis: (signal) => analysisLimiter.acquire(signal),
  provider: (signal) => providerLimiter.acquire(signal),
};

type JobRequest = Job['request'];

interface ActiveJob {
  readonly kind: JobKind;
  readonly request: JobRequest;
  readonly controller: AbortController;
  /** Resolves once the final state is stored, once the service has let go of the job, or when it was refused. */
  readonly finished: PromiseWithResolvers<void>;
  /** Rejects when the job is refused; there is none then. */
  accepted?: Promise<Job>;
  /** The current state, newer than the stored record. Missing until the job is accepted. */
  job?: Job;
  /** The last write of the record. They take turns, or an old state could replace a newer one. */
  saving: Promise<boolean>;
}

/** Every job that is not safely on disk as finished. Look here before the store. */
const active = new Map<string, ActiveJob>();
let stopping = false;

const STOPPED = new DOMException('The service is stopping', 'AbortError');

const failed = (code: string, retryable: boolean, message: string): Outcome => ({ status: 'failed', error: { code, message, retryable } });
const INPUT_LOST = failed('service_restarted', true, 'The service stopped before this job finished, and it cannot go on from there. Start it again.');
const KEEPS_DYING = failed('interrupted_repeatedly', false, `This job was interrupted ${MAX_INTERRUPTIONS} times, perhaps because it needs more memory than the server has. Give the server more, or make the job smaller: export a shorter range or a lower resolution, or transcribe with a smaller speech model.`);
const SUBMISSION_UNKNOWN = failed('submission_unknown', false, 'This job sent a paid request and stopped before it knew the result. The request was not sent again. Look at the account of the provider before you repeat the job.');
const NOT_PAID_AGAIN = failed('restored_before_payment', false, 'This job came back with a backup. It was about to send a paid request, which was not sent, because the original job may already have sent it. Look at the account of the provider before you start the job again.');
const OUTDATED = failed('service_outdated', true, 'CTD Edit Studio was updated while the service was running. Restart the service, then start the job again.');

let attemptJob = runAttempt;

/** For verifies, which keep everything real except the worker. Returns the previous one. */
export function replaceAttemptRunner(run: typeof runAttempt): typeof runAttempt {
  const previous = attemptJob;
  attemptJob = run;
  return previous;
}

function ended({ phase: _phase, tempDir: _temp, cancelRequested: _cancel, ...job }: Job, outcome: Outcome): Job {
  return {
    ...job,
    ...outcome,
    ...(outcome.status === 'completed' ? { progress: 1, processedFrames: job.totalFrames } : {}),
    finishedAt: Date.now(),
  };
}

function log(what: string): (error: unknown) => void {
  return (error) => console.error(`[headless] ${what}:`, error);
}

/** Resolves when `event` does, when the time is up or when the caller disconnects. */
async function waitAtMost(event: Promise<unknown>, ms: number, signals: readonly AbortSignal[] = []): Promise<void> {
  const timer = new AbortController();
  await Promise.race([
    event,
    delay(ms, undefined, { signal: AbortSignal.any([...signals, timer.signal]) }).catch(() => undefined),
  ]);
  timer.abort();
}

/** Resolves with false instead of throwing: the work must not end because of a bookkeeping error. */
function save(entry: ActiveJob): Promise<boolean> {
  return entry.saving = entry.saving.then(async () => {
    const job = entry.job!;
    try {
      await jobStore.write(job);
      return true;
    } catch (error) {
      log(`could not store job ${job.id}${job.cancelRequested ? ', which would run again after a restart although it was cancelled' : ''}`)(error);
      return false;
    }
  });
}

function activate(kind: JobKind, request: JobRequest, job?: Job): ActiveJob {
  return { kind, request, job, controller: new AbortController(), finished: Promise.withResolvers(), saving: Promise.resolve(true) };
}

/** Freeze the input and store the job. Rejects with the reason when the kind refuses it. */
async function accept({ kind, request, controller: { signal } }: ActiveJob, id: string, principal: Principal): Promise<Job> {
  const { projectId } = request;
  const { input, revision, details, leftovers } = await kind.accept(request, signal).catch((error: unknown) => {
    if (signal.reason === STOPPED) throw serviceStopping();
    if (signal.aborted) throw new ApiError('conflict', 'This job was cancelled before it started.');
    throw error;
  });
  const createdAt = Date.now();
  const job: Job = {
    id, projectId, kind: kind.name, status: 'queued', revision, ...details, createdAt, createdBy: actorOf(principal),
    progress: 0, attempt: 0, interruptions: 0, request,
  };
  try {
    await inputStore.write({ id, projectId, createdAt, input, leftovers });
    await jobStore.write(job);
  } catch (error) {
    await Promise.all(leftovers.map(removeLeftover));
    await removeWork(job).catch(log(`could not tidy up after job ${id}`));
    // It may be there although writing it failed. The same requestId would then find a job that never runs.
    await jobStore.remove(projectId, id).catch(log(`could not remove job ${id}`));
    throw error;
  }
  return job;
}

/** One go at the work in a worker of its own. Returns the outcome only if the job cannot go on. */
async function attempt(entry: ActiveJob): Promise<Outcome | undefined> {
  const { kind, controller: { signal } } = entry;
  const release = await LANES[kind.lane](signal).catch(() => undefined);
  if (!release) return undefined; // Cancelled or stopped while it waited.
  let tempDir: string | undefined;
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'occ-job-'));
    const job = entry.job = {
      ...entry.job!, status: 'running', attempt: entry.job!.attempt + 1, startedAt: Date.now(), tempDir,
    };
    await save(entry);
    const folder = attemptFolder(job);
    await removeAttempts(job);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // Preparing cannot be stopped, but nobody has to wait for it.
    signal.throwIfAborted();
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const env = await Promise.race([kind.prepare?.(job), aborted]) ?? {};
    let savedAt = 0;
    const { limit, exit } = await attemptJob({
      job, folder, env, limits: kind.limits, signal,
      onProgress(progress) {
        const isNewPhase = progress.phase !== undefined && progress.phase !== entry.job!.phase;
        entry.job = { ...entry.job!, ...progress };
        if (!isNewPhase && Date.now() - savedAt < SAVE_PROGRESS_MS) return;
        savedAt = Date.now();
        void save(entry);
      },
      async onPaid(paid) {
        const { paid: before } = entry.job!;
        if (paid.state === 'submitting' && entry.job!.restoredAt !== undefined) throw new Error('the original job may have sent it');
        entry.job = { ...entry.job!, paid };
        if (await save(entry)) return;
        // Not sent then. But one that was accepted stays so, on disk or not.
        if (paid.state === 'submitting') entry.job = { ...entry.job!, paid: before };
        throw new Error('not stored');
      },
    });
    if (signal.aborted || await readResult(job)) return undefined;
    if (limit) return { status: 'failed', error: limit };
    log(`the worker of job ${job.id} died`)(exit);
    entry.job = requeued(entry.job!, job.interruptions + 1);
    await save(entry);
    return undefined;
  } catch (error) {
    if (signal.aborted) return undefined;
    if (entry.job!.paid?.state !== 'accepted' || storageFailure(error) !== 'storage_full') return unexpected(error, entry.job!);
    // Its result is paid for, so it waits for space instead of being given up.
    log(`no space to go on with job ${entry.job!.id}`)(error);
    await delay(SPACE_WAIT_MS, undefined, { signal }).catch(() => undefined);
    return undefined;
  } finally {
    if (tempDir) await removeLeftover(tempDir);
    release();
  }
}

function unexpected(error: unknown, { id }: Job): Outcome {
  const { code, message } = toApiError(error, `job ${id}`);
  return failed(code, true, message);
}

/** How a job that has no worker ends, or undefined if it has to run (again). The order matters. */
async function conclude(job: Job, kind: JobKind, signal: AbortSignal): Promise<Outcome | undefined> {
  // Whatever happened after it, what is in the library is done.
  const committed = await kind.committed(job);
  if (committed) return committed;
  if (job.cancelRequested) return { status: 'cancelled' };
  const end = await readResult(job);
  if (end && 'result' in end) return kind.commit(job, end.result, attemptFolder(job), signal);
  if (job.paid?.state === 'submitting' && end?.error.code !== 'provider_refused') {
    if (end) log(`job ${job.id} does not know what became of its paid request`)(end.error.stack ?? end.error.message);
    return SUBMISSION_UNKNOWN;
  }
  if (end) {
    if (end.error.code === 'paid_request_refused' && job.restoredAt !== undefined) return NOT_PAID_AGAIN;
    log(`job ${job.id} failed`)(end.error.stack ?? end.error.message);
    return end.error.code === 'service_outdated' ? OUTDATED : { status: 'failed', error: kind.failure(end.error) };
  }
  if (!await inputStore.read(job.projectId, job.id)) return INPUT_LOST;
  return job.interruptions >= MAX_INTERRUPTIONS ? KEEPS_DYING : undefined;
}

async function finish(entry: ActiveJob, outcome: Outcome): Promise<void> {
  const job = entry.job = ended(entry.job!, outcome);
  const { id, projectId } = job;
  const isSaved = await save(entry);
  // Unsaved, it stays in memory: the record on disk would claim that it still runs.
  if (isSaved) active.delete(id);
  entry.finished.resolve();
  await removeLeftover(jobFolder(job)); // Large, and never needed again.
  if (!isSaved) return;
  await removeWork(job);
  const old = (await jobStore.list(projectId)).filter(isFinished).slice(KEEP_FINISHED);
  await Promise.all(old.map((record) => jobStore.remove(projectId, record.id)));
}

/** End the job, or let go of it if the service stops. False if it has to run (again). */
async function settle(entry: ActiveJob, known?: Outcome): Promise<boolean> {
  const job = entry.job!;
  const { kind, controller: { signal } } = entry;
  const outcome = known && job.paid ? SUBMISSION_UNKNOWN : known ?? await conclude(job, kind, signal).catch((error: unknown) => (
    signal.aborted && error === signal.reason ? undefined : unexpected(error, job)
  ));
  if (outcome) {
    await finish(entry, outcome).catch(log(`could not tidy up after job ${job.id}`));
    return true;
  }
  if (signal.reason !== STOPPED) return false;
  // Not an interruption: the next service runs it as if it had waited all the time.
  entry.job = requeued(entry.job!);
  await save(entry);
  active.delete(job.id);
  entry.finished.resolve();
  return true;
}

async function follow(entry: ActiveJob): Promise<void> {
  while (!await settle(entry, await attempt(entry)));
}

function launch(kind: JobKind, id: string, request: JobRequest, principal: Principal): ActiveJob {
  if (stopping) throw serviceStopping();
  const unfinished = [...active.values()].filter(({ job }) => !(job && isFinished(job)));
  if (unfinished.filter((entry) => entry.request.projectId === request.projectId).length >= MAX_UNFINISHED.project) {
    throw new ApiError('conflict', `This project already has ${MAX_UNFINISHED.project} unfinished jobs. Try again when one has finished, or cancel one.`);
  }
  if (unfinished.length >= MAX_UNFINISHED.library) {
    throw new ApiError('conflict', `The service already has ${MAX_UNFINISHED.library} unfinished jobs, of all projects together. Try again when some have finished.`);
  }
  const entry = activate(kind, request);
  entry.accepted = accept(entry, id, principal);
  active.set(id, entry);
  entry.accepted.then(
    (job) => {
      const { signal } = entry.controller;
      // Cancelled when it was too late to refuse it.
      entry.job = signal.aborted && signal.reason !== STOPPED ? { ...job, cancelRequested: true } : job;
      return follow(entry);
    },
    () => {
      active.delete(id);
      entry.finished.resolve();
    },
  );
  return entry;
}

/** Repeating a request with the same id returns its job instead of doing the work twice. */
export async function startJob(
  kindName: string,
  request: JobRequest,
  principal: Principal,
  id: string = randomUUID(),
): Promise<Job> {
  const kind = JOB_KINDS.get(kindName)!;
  // Only claiming the id needs a turn. Accepting a job can take minutes.
  const known = await withLock(`job:${id}`, async () => (
    active.get(id) ?? await jobStore.read(request.projectId, id) ?? launch(kind, id, request, principal)
  ));
  const isActive = 'controller' in known;
  if ((isActive ? known.kind.name : known.kind) !== kindName || !isDeepStrictEqual(known.request, request)) {
    throw new ApiError('conflict', 'This requestId already belongs to a different job. Use a new one.');
  }
  return isActive ? known.job ?? known.accepted! : known;
}

function activeIn(projectId: string, jobId: string): ActiveJob | undefined {
  const entry = active.get(jobId);
  return entry?.request.projectId === projectId ? entry : undefined;
}

async function currentJob(projectId: string, jobId: string, entry?: ActiveJob): Promise<Job> {
  const job = entry?.job ?? await jobStore.read(projectId, jobId);
  if (!job) throw new ApiError('not_found', `No job ${jobId} in this project.`);
  return job;
}

export async function getJob(
  projectId: string,
  jobId: string,
  waitMs: number,
  signal: AbortSignal,
): Promise<Job> {
  const entry = activeIn(projectId, jobId);
  if (entry) await waitAtMost(entry.finished.promise, waitMs, [signal]);
  return currentJob(projectId, jobId, entry);
}

export async function listJobs(projectId: string): Promise<readonly Job[]> {
  // Collected before reading the disk, so that a job which ends meanwhile is not shown as running.
  const live = new Map([...active].filter(([, { request }]) => request.projectId === projectId));
  return (await jobStore.list(projectId)).map((job) => live.get(job.id)?.job ?? job);
}

/** Of all projects, in the order in which they came. */
export function unfinishedJobs(): Job[] {
  return [...active.values()].flatMap(({ job }) => (job && !isFinished(job) ? [job] : []))
    .sort((left, right) => left.createdAt - right.createdAt);
}

/** Needs the scope with which this kind of job is started. */
export async function cancelJob(projectId: string, jobId: string, { scopes }: Principal): Promise<Job> {
  const entry = activeIn(projectId, jobId);
  if (!entry) return currentJob(projectId, jobId);
  const { kind: { name, scope }, controller, finished } = entry;
  if (!scopes.includes(scope)) {
    throw new ApiError('forbidden', `Cancelling a job of the kind "${name}" needs a key with the "${scope}" scope.`);
  }
  if (entry.job && !isFinished(entry.job)) {
    // First, so that a crash from here on cannot start it again.
    entry.job = { ...entry.job, cancelRequested: true };
    await save(entry);
  }
  controller.abort();
  await waitAtMost(finished.promise, CANCEL_WAIT_MS);
  if (entry.job && !isFinished(entry.job)) {
    throw new ApiError('unavailable', 'The job is still stopping. Read it again with get_job.');
  }
  return currentJob(projectId, jobId, entry);
}

/** Cancel everything that a project still has, also what is only being accepted. Throws when one does not stop in time. */
export async function cancelJobsOf(projectId: string): Promise<void> {
  const ids = [...active].filter(([, { request }]) => request.projectId === projectId).map(([id]) => id);
  // One that is refused while it stops leaves no record, and that is as good.
  await Promise.all(ids.map((id) => cancelJob(projectId, id, OPERATOR).catch((error: unknown) => {
    if (!(error instanceof ApiError && error.code === 'not_found')) throw error;
  })));
}

/** Take over the unfinished jobs of a previous run, and remove what the others left. Nothing runs yet. */
export async function recoverJobs(): Promise<void> {
  stopping = false;
  active.clear();
  for (const projectId of await jobStore.projectIds()) {
    for (const job of await jobStore.list(projectId)) {
      const kind = JOB_KINDS.get(job.kind); // Missing if a newer version was here before.
      if (isFinished(job) || !kind) continue;
      if (job.tempDir) {
        await killProcesses(job.tempDir);
        await removeLeftover(job.tempDir);
      }
      const isInterrupted = job.status === 'running';
      active.set(job.id, activate(kind, job.request, isInterrupted ? requeued(job, job.interruptions + 1) : job));
    }
  }
  for (const projectId of await inputStore.projectIds()) {
    for (const id of await inputStore.ids(projectId)) {
      const job = await jobStore.read(projectId, id);
      if (!job || isFinished(job)) await removeWork({ projectId, id });
    }
  }
  await removeUnrecordedFiles(inputStore);
}

/**
 * Finish or go on with what recoverJobs() found, the oldest first. Only when everything else has been
 * recovered: finishing a job stores artifacts and edits.
 */
export function resumeJobs(): void {
  const waiting = [...active.values()].sort((left, right) => left.job!.createdAt - right.job!.createdAt);
  void (async () => {
    for (const entry of waiting) {
      const settled = settle(entry).then((isSettled) => { if (!isSettled) void follow(entry); });
      await waitAtMost(settled, RESUME_WAIT_MS); // Its edit may have to wait for another editor.
    }
  })();
}

/** Stop the workers on shutdown. The next service goes on with their jobs. */
export async function stopJobs(): Promise<void> {
  stopping = true;
  for (const { controller } of active.values()) controller.abort(STOPPED);
  // A result that is being stored may take longer. The next service then finds what became of it.
  await waitAtMost(Promise.all([...active.values()].map(({ finished }) => finished.promise)), STOP_WAIT_MS);
  await Promise.all([...active.values()].map((entry) => entry.job && isFinished(entry.job) && save(entry)));
}
