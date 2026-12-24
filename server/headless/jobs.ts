// Exports as jobs. The generation job behind each one lives in memory and lasts an
// hour; the record kept here is what clients see, and it survives a restart.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { exportFailureFrom } from '../../src/export/exportFailure.ts';
import { clientErrorMessage } from '../error-scrub.ts';
import { uploadDir, uploadNameOfSource } from '../media-dir.ts';
import type { startExportJob } from '../plugins/export-job-submission.ts';
import { EXPORT_MEDIA, type ExportRequest, ExportRequestError } from '../plugins/export-plan.ts';
import {
  cleanupStaleExportFiles,
  EXPORT_JOB_RETENTION_MS,
  retainUnresolvedExportRecovery,
} from '../plugins/export-runtime.ts';
import {
  deleteGenerationJob,
  getGenerationJobSnapshot,
  type GenerationJobSnapshot,
  initializeGenerationJobs,
} from '../plugins/generation-jobs.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { artifactStore, storeArtifact } from './artifacts.ts';
import { actorOf, ApiError, serviceStopping, type Actor, type JsonObject, type Principal } from './contract.ts';
import { withLock } from './lock.ts';
import { recordStore, type StoredRecord } from './records.ts';
import { requireProject, requireRevision } from './transaction.ts';

const MAX_UNFINISHED = 20;
const KEEP_FINISHED = 200;
const POLL_MS = 100;
const CANCEL_WAIT_MS = 15_000;
const STOP_WAIT_MS = 5_000;

export const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
type JobStatus = (typeof JOB_STATUSES)[number];

export interface ExportArguments extends Pick<
  ExportRequest,
  'format' | 'codec' | 'name' | 'resolution' | 'fps' | 'startFrame' | 'endFrameExclusive' | 'videoBitrate'
> {
  readonly projectId: string;
  readonly expectedRevision?: string;
  readonly timelineId?: string;
}

export interface Job extends StoredRecord {
  readonly status: JobStatus;
  /** What the export shows, whatever happens to the project afterwards. */
  readonly revision: string;
  readonly timelineId: string;
  readonly format: 'video' | 'audio';
  readonly name: string;
  readonly createdBy: Actor;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  /** 0 to 1. Stored only when the status changes. */
  readonly progress: number;
  readonly phase?: string;
  readonly processedFrames?: number;
  readonly totalFrames?: number;
  readonly artifactId?: string;
  readonly error?: { readonly code: string; readonly message: string; readonly retryable: boolean };
  /** Recognises a repeated request. Not for clients. */
  readonly request: ExportArguments;
}

type Outcome = Pick<Job, 'status' | 'artifactId' | 'error'>;

interface ActiveExport {
  readonly request: ExportArguments;
  readonly controller: AbortController;
  /** Rejects when the export is refused; there is no job then. */
  readonly accepted: Promise<Job>;
  /** Resolves once the final state is stored, or when the export was refused. */
  readonly finished: PromiseWithResolvers<void>;
  /** The current state, newer than the stored record. Missing until the export is accepted. */
  job?: Job;
}

const store = recordStore<Job>('jobs', (value: JsonObject) => (
  JOB_STATUSES.includes(value.status as JobStatus) && typeof value.createdAt === 'number'
    ? value as unknown as Job
    : null
));
/** Every export that is not safely on disk as finished. Look here before the store. */
const active = new Map<string, ActiveExport>();
let stopping = false;

const STOPPED = new DOMException('The service is stopping', 'AbortError');
const INTERRUPTED: Outcome = {
  status: 'failed',
  error: {
    code: 'service_restarted',
    message: 'The service stopped before this export finished. Start the export again.',
    retryable: true,
  },
};

let startRender: typeof startExportJob = async (body, options) => {
  const { startExportJob } = await import('../plugins/export-job-submission.ts');
  return startExportJob(body, options);
};

/** For the verify, which keeps everything real except the rendering. Returns the previous one. */
export function replaceRenderer(renderer: typeof startExportJob): typeof startExportJob {
  const previous = startRender;
  startRender = renderer;
  return previous;
}

function isFinished({ status }: Job): boolean {
  return status !== 'queued' && status !== 'running';
}

function ended({ phase: _phase, ...job }: Job, outcome: Outcome): Job {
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

/** One line without host paths. The scrubber alone misses folders with unusual names. */
function publicMessage(error: unknown): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const directory of [uploadDir(), runtimeProfile().rootDir]) {
    message = message.replaceAll(directory, '…');
  }
  return clientErrorMessage(message.split('\n', 1)[0]).slice(0, 500);
}

function refusal(error: unknown): ApiError {
  // The exporter says RangeError when the frames do not fit the timeline.
  if (error instanceof ExportRequestError || error instanceof RangeError) {
    return new ApiError('invalid_request', publicMessage(error));
  }
  const failure = exportFailureFrom(error);
  if (failure?.code === 'insufficient_disk_space') return new ApiError('storage_full', failure.message);
  if (failure?.code === 'export_media_preflight_failed') {
    return new ApiError(
      'export_rejected',
      'Media on this timeline is missing or cannot be read. Import or replace it, then export again.',
      { issues: (failure.mediaIssues ?? []).slice(0, 50).map(({ message: _message, source: _source, ...where }) => where) },
    );
  }
  // The exporter words this one in Chinese and suggests the browser.
  if (failure?.code === 'export_resolution_unsupported') {
    return new ApiError(
      'export_rejected',
      'This canvas cannot be scaled exactly to that resolution. Choose another one, or leave it out to keep the canvas size.',
    );
  }
  return new ApiError('export_rejected', publicMessage(error));
}

function renderError(snapshot: GenerationJobSnapshot | undefined): Job['error'] {
  const failure = exportFailureFrom(snapshot?.params.exportFailure);
  if (!failure) {
    return { code: 'export_failed', message: 'The export stopped unexpectedly. Start it again.', retryable: true };
  }
  const { code, retryable } = failure;
  return {
    code,
    message: code === 'export_out_of_memory'
      ? 'The service ran out of memory while exporting. Export a shorter range or a lower resolution.'
      : publicMessage(failure.message),
    retryable,
  };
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

/** Resolves with false instead of throwing: a render must not end because of a bookkeeping error. */
async function trySave(job: Job): Promise<boolean> {
  try {
    await store.write(job);
    return true;
  } catch (error) {
    log(`could not store export ${job.id}`)(error);
    return false;
  }
}

/**
 * An earlier run, or a start that was refused late, can leave a generation job with this
 * id. startExportJob would return that one instead of rendering.
 */
async function clearGenerationJob(id: string): Promise<void> {
  // Loads Remotion, so only once somebody exports.
  const { prepareServerExports } = await import('../plugins/export.ts');
  prepareServerExports();
  await initializeGenerationJobs();
  await deleteGenerationJob(id);
  if (getGenerationJobSnapshot(id)) {
    throw new ApiError('unavailable', 'An earlier export with this requestId is still stopping. Try again shortly.');
  }
}

/** Freeze the project and queue the render. Rejects with the reason when that is refused. */
async function accept(
  id: string,
  request: ExportArguments,
  principal: Principal,
  controller: AbortController,
): Promise<Job> {
  const { projectId, expectedRevision, timelineId, ...settings } = request;
  const { doc, revision } = expectedRevision === undefined
    ? await requireProject(projectId)
    : await requireRevision(projectId, expectedRevision);
  const timeline = doc.timelines.find((candidate) => candidate.id === (timelineId ?? doc.activeTimelineId));
  if (!timeline) throw new ApiError('not_found', `No timeline ${timelineId ?? ''} in this project.`);
  if (!timeline.items.length) throw new ApiError('export_rejected', 'This timeline is empty. Add a clip before exporting it.');
  await clearGenerationJob(id);
  try {
    await startRender(
      { ...settings, state: timeline, project: doc, timelineId: timeline.id, operationId: id },
      {
        controller,
        onRenderFailure: (failure) => log(`export ${id} failed (${failure.stage}/${failure.code})`)(failure.message),
        onMediaCleanupError: log(`could not remove temporary media of export ${id}`),
      },
    );
  } catch (error) {
    if (controller.signal.reason === STOPPED) throw serviceStopping();
    if (controller.signal.aborted) throw new ApiError('conflict', 'This export was cancelled before it started.');
    throw refusal(error);
  }
  const { params, createdAt } = getGenerationJobSnapshot(id)!;
  const job: Job = {
    id,
    projectId,
    status: 'queued',
    revision,
    timelineId: timeline.id,
    format: params.format as Job['format'],
    name: params.name as string,
    createdAt,
    createdBy: actorOf(principal),
    progress: 0,
    totalFrames: params.totalFrames as number,
    request,
  };
  try {
    await store.write(job);
  } catch (error) {
    controller.abort();
    throw error;
  }
  return job;
}

/** The first outcome counts: stopJobs may have given up on a render that ends later. */
async function finish(entry: ActiveExport, outcome: Outcome): Promise<void> {
  const job = entry.job = isFinished(entry.job!) ? entry.job! : ended(entry.job!, outcome);
  // Unsaved, it stays in memory: the record on disk would claim that it still runs.
  if (await trySave(job)) active.delete(job.id);
  entry.finished.resolve();
}

async function outcomeOf(
  job: Job,
  snapshot: GenerationJobSnapshot | undefined,
  signal: AbortSignal,
): Promise<Outcome> {
  const { result } = snapshot ?? {};
  if (result) {
    try {
      const { id } = await storeArtifact({
        projectId: job.projectId,
        jobId: job.id,
        revision: job.revision,
        sourcePath: join(uploadDir(), uploadNameOfSource(result.path)!),
        name: job.name,
        media: EXPORT_MEDIA[result.codec as keyof typeof EXPORT_MEDIA],
      });
      return { status: 'completed', artifactId: id };
    } catch (error) {
      log(`could not keep the result of export ${job.id}`)(error);
      return {
        status: 'failed',
        error: { code: 'artifact_not_stored', message: 'The export finished, but its file could not be stored.', retryable: true },
      };
    }
  }
  if (signal.aborted) return signal.reason === STOPPED ? INTERRUPTED : { status: 'cancelled' };
  return { status: 'failed', error: renderError(snapshot) };
}

/** Mirror the generation job until it ends, then keep its result, drop it and the oldest records. */
async function follow(entry: ActiveExport, accepted: Job): Promise<void> {
  const { id, projectId } = accepted;
  let job = entry.job = accepted;
  let snapshot = getGenerationJobSnapshot(id);
  while (snapshot?.status === 'queued' || snapshot?.status === 'running') {
    const { status, progress, phase, processedFrames, totalFrames = job.totalFrames, timestamps } = snapshot;
    const started = status !== job.status;
    job = entry.job = {
      ...job, status, progress: progress / 100, phase, processedFrames, totalFrames, startedAt: timestamps.startedAt,
    };
    if (started) await trySave(job);
    await delay(POLL_MS);
    if (isFinished(entry.job)) return;
    snapshot = getGenerationJobSnapshot(id);
  }
  entry.job = { ...job, startedAt: snapshot?.timestamps.startedAt };
  await finish(entry, await outcomeOf(job, snapshot, entry.controller.signal));
  await deleteGenerationJob(id);
  const old = (await store.list(projectId)).filter(isFinished).slice(KEEP_FINISHED);
  await Promise.all(old.map((record) => store.remove(projectId, record.id)));
}

function launch(id: string, request: ExportArguments, principal: Principal): ActiveExport {
  if (stopping) throw serviceStopping();
  const unfinished = [...active.values()].filter((entry) => (
    entry.request.projectId === request.projectId && !(entry.job && isFinished(entry.job))
  ));
  if (unfinished.length >= MAX_UNFINISHED) {
    throw new ApiError('conflict', `This project already has ${MAX_UNFINISHED} unfinished exports. Try again when one has finished, or cancel one.`);
  }
  const controller = new AbortController();
  const accepted = accept(id, request, principal, controller);
  const entry: ActiveExport = { request, controller, accepted, finished: Promise.withResolvers() };
  active.set(id, entry);
  accepted.then(
    (job) => follow(entry, job).catch(log(`could not tidy up after export ${id}`)),
    () => {
      active.delete(id);
      entry.finished.resolve();
    },
  );
  return entry;
}

/** Repeating a request with the same id returns its job instead of exporting twice. */
export async function startExport(
  request: ExportArguments,
  principal: Principal,
  id: string = randomUUID(),
): Promise<Job> {
  // Only claiming the id needs a turn. Accepting an export can take minutes.
  const known = await withLock(`export:${id}`, async () => (
    active.get(id) ?? await store.read(request.projectId, id) ?? launch(id, request, principal)
  ));
  if (!isDeepStrictEqual(known.request, request)) {
    throw new ApiError('conflict', 'This requestId already belongs to a different export. Use a new one.');
  }
  return 'accepted' in known ? known.job ?? known.accepted : known;
}

function activeIn(projectId: string, jobId: string): ActiveExport | undefined {
  const entry = active.get(jobId);
  return entry?.request.projectId === projectId ? entry : undefined;
}

async function currentJob(projectId: string, jobId: string, entry?: ActiveExport): Promise<Job> {
  const job = entry?.job ?? await store.read(projectId, jobId);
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
  return (await store.list(projectId)).map((job) => live.get(job.id)?.job ?? job);
}

export async function cancelJob(projectId: string, jobId: string): Promise<Job> {
  const entry = activeIn(projectId, jobId);
  if (entry) {
    entry.controller.abort();
    await waitAtMost(entry.finished.promise, CANCEL_WAIT_MS);
    if (entry.job && !isFinished(entry.job)) {
      throw new ApiError('unavailable', 'The export is still stopping. Read it again with get_job.');
    }
  }
  return currentJob(projectId, jobId, entry);
}

async function removeStaleRenders(): Promise<void> {
  const failed = log('could not remove an unfinished render');
  await cleanupStaleExportFiles(uploadDir(), {
    shouldRetain: retainUnresolvedExportRecovery,
    onError: (_path, error) => failed(error),
  }).catch(failed);
}

/** Settle what a previous run left unfinished: completed if its file was stored, else failed and retryable. */
export async function recoverJobs(): Promise<void> {
  stopping = false;
  for (const projectId of await store.projectIds()) {
    const interrupted = (await store.list(projectId)).filter((job) => !isFinished(job));
    if (!interrupted.length) continue;
    const stored = new Map((await artifactStore.list(projectId)).map(({ id, jobId }) => [jobId, id]));
    await Promise.all(interrupted.map((job) => {
      const artifactId = stored.get(job.id);
      const entry: ActiveExport = {
        request: job.request, controller: new AbortController(), accepted: Promise.resolve(job), finished: Promise.withResolvers(), job,
      };
      active.set(job.id, entry);
      return finish(entry, artifactId ? { status: 'completed', artifactId } : INTERRUPTED);
    }));
  }
  await removeStaleRenders();
  // A file from minutes ago may belong to an editor that is rendering right now. Look again later.
  setTimeout(() => void removeStaleRenders(), EXPORT_JOB_RETENTION_MS).unref();
}

/** Stop running work on shutdown and record why. */
export async function stopJobs(): Promise<void> {
  stopping = true;
  for (const { controller } of active.values()) controller.abort(STOPPED);
  await waitAtMost(Promise.all([...active.values()].map(({ finished }) => finished.promise)), STOP_WAIT_MS);
  await Promise.all([...active].map(([id, entry]) => {
    // A finished render that is still being stored may yet succeed. recoverJobs will know.
    const storing = getGenerationJobSnapshot(id)?.status === 'succeeded';
    return entry.job && !storing && finish(entry, INTERRUPTED);
  }));
}
