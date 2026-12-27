// What the service keeps on disk about a job, in three places: the record that clients see,
// the frozen input from which every attempt starts, and a folder per attempt. Together they
// tell the next service exactly how far a job got.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWriteFile } from '../plugins/project-store-durable.ts';
import { deleteStoredEntry, getStoredEntry } from '../plugins/project-store.ts';
import type { Actor, JsonObject } from './contract.ts';
import type { PackageFormat } from './kinds/export-package.ts';
import { entriesOf, recordStore, removeLeftover, type StoredRecord } from './records.ts';

export const JOB_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
type JobStatus = (typeof JOB_STATUSES)[number];

export interface JobError {
  readonly code: string;
  /** For people, without host paths. */
  readonly message: string;
  /** True when the same request may well succeed the next time. */
  readonly retryable: boolean;
}

export interface JobProgress {
  /** 0 to 1. */
  readonly progress?: number;
  readonly phase?: string;
  readonly processedFrames?: number;
  readonly totalFrames?: number;
}

/** A request that costs money. "submitting" is stored before it is sent, so a job that ends there may have been charged. */
export interface PaidRequest {
  readonly provider: string;
  readonly state: 'submitting' | 'accepted';
  /** With which an accepted request can be followed instead of being sent again. */
  readonly taskId?: string;
}

export interface Job extends StoredRecord, JobProgress {
  /** The name of its JobKind. */
  readonly kind: string;
  readonly status: JobStatus;
  /** The project as the job sees it, whatever happens to the project afterwards. */
  readonly revision: string;
  readonly createdBy: Actor;
  readonly progress: number;
  /** How often the work was started. */
  readonly attempt: number;
  /** How often its worker or the service died during the work. A normal stop of the service does not count. */
  readonly interruptions: number;
  /** Of the newest attempt. */
  readonly startedAt?: number;
  readonly finishedAt?: number;
  /** Set when a backup brought the unfinished job back. It then sends no paid request: the original may have sent it since. */
  readonly restoredAt?: number;
  /** Of an export. */
  readonly timelineId?: string;
  readonly format?: 'video' | 'audio' | PackageFormat;
  readonly name?: string;
  readonly artifactId?: string;
  /** Of a transcription. */
  readonly assetId?: string;
  /** What it reports when it is completed, besides the artifact of an export. */
  readonly output?: JsonObject;
  readonly error?: JobError;
  // The rest is not for clients.
  /** Recognises a repeated request. */
  readonly request: JsonObject & { readonly projectId: string };
  readonly cancelRequested?: boolean;
  /** Temporary folder of the running attempt. Its path also marks the processes that belong to it. */
  readonly tempDir?: string;
  readonly paid?: PaidRequest;
}

/** How a job ended. */
export type Outcome =
  | { readonly status: 'completed'; readonly artifactId?: string; readonly output?: JsonObject }
  | { readonly status: 'failed'; readonly error: JobError }
  | { readonly status: 'cancelled' };

export interface FrozenInput extends StoredRecord {
  /** What the task of the kind works on. */
  readonly input: JsonObject;
  /** Files outside the job's own folder that it needs until it ends. */
  readonly leftovers: readonly string[];
}

export const jobStore = recordStore<Job>('jobs', (value) => (
  JOB_STATUSES.includes(value.status as JobStatus) && typeof value.createdAt === 'number'
    && value.request !== null && typeof value.request === 'object'
    // Older services only exported, and once per job.
    ? { kind: 'export', attempt: 1, interruptions: 0, ...value } as unknown as Job
    : null
));

/** Written before the job and removed after its end is stored, so an input without an unfinished job is left over. */
export const inputStore = recordStore<FrozenInput>('job-inputs', (value) => (
  value.input !== null && typeof value.input === 'object' && Array.isArray(value.leftovers)
    ? value as unknown as FrozenInput
    : null
));

type JobId = Pick<Job, 'projectId' | 'id'>;

/** Back in the queue. The next attempt starts from the beginning. */
export function requeued({ phase: _phase, tempDir: _temp, startedAt: _started, processedFrames: _frames, ...job }: Job, interruptions = job.interruptions): Job {
  return { ...job, status: 'queued', progress: 0, interruptions };
}

export function isFinished({ status }: Job): boolean {
  return status !== 'queued' && status !== 'running';
}

export function jobView({ request: _request, cancelRequested: _cancel, tempDir: _temp, paid: _paid, ...job }: Job): JsonObject {
  return job;
}

export const inputPath = ({ projectId, id }: JobId) => join(inputStore.directory(projectId), `${id}.json`);
export const jobFolder = ({ projectId, id }: JobId) => join(inputStore.directory(projectId), id);
/** Each attempt has its own, because the worker of the one before may take a moment to die. */
export const attemptFolder = (job: Job) => join(jobFolder(job), String(job.attempt));
/** The folder beside that of an attempt which the next one finds again. */
export const sharedFolder = (attempt: string) => join(dirname(attempt), 'shared');

/** Remove what earlier attempts left, except what they share. */
export async function removeAttempts(job: JobId): Promise<void> {
  const old = (await entriesOf(jobFolder(job))).filter((name) => name !== 'shared');
  await Promise.all(old.map((name) => removeLeftover(join(jobFolder(job), name))));
}

/** An error on its way out of the worker. */
export interface TaskError {
  readonly message: string;
  readonly stack?: string;
  readonly code?: unknown;
  /** The details of an ExportFailureError. */
  readonly failure?: unknown;
}
/** The last thing an attempt writes. Without it, the worker died. */
export type AttemptResult = { readonly result: JsonObject } | { readonly error: TaskError };

export function writeResult(folder: string, result: AttemptResult): Promise<void> {
  return atomicWriteFile(join(folder, 'result.json'), JSON.stringify(result));
}

export async function readResult(job: Job): Promise<AttemptResult | undefined> {
  try {
    return JSON.parse(await readFile(join(attemptFolder(job), 'result.json'), 'utf8')) as AttemptResult;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Where the project store has the outcome of a job that edits its project, from the edit until
 * the job's end is stored. The commit of such a kind passes `{ [editKey(job)]: outcome }` as
 * `alongside`, and its committed() returns committedEdit(job). No crash can then repeat the edit.
 */
export const editKey = ({ projectId, id }: JobId) => `headless-job:${projectId}:${id}`;

export async function committedEdit(job: JobId): Promise<Outcome | undefined> {
  const { found, value } = await getStoredEntry(editKey(job));
  return found ? value as Outcome : undefined;
}

/** Remove what only an unfinished job needs. The input goes last: while it is there, the next start tries again. */
export async function removeWork(job: JobId): Promise<void> {
  const { projectId, id } = job;
  const { leftovers = [] } = await inputStore.read(projectId, id) ?? {};
  await Promise.all([jobFolder(job), ...leftovers].map(removeLeftover));
  await deleteStoredEntry(editKey(job));
  await inputStore.remove(projectId, id);
}
