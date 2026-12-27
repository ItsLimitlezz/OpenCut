// The kinds of work that run as jobs. To add one, write a kind file like kinds/transcribe.ts and add
// the kind to the list below. A task that loads a lot gets a file of its own, like kinds/export-task.ts.
import type { JsonObject, Scope } from './contract.ts';
import type { JobLimits } from './job-limits.ts';
import type { Job, JobError, JobProgress, Outcome, PaidRequest, TaskError } from './job-record.ts';
import { exportKind } from './kinds/export.ts';
import { generateVideoKind } from './kinds/generate-video.ts';
import { importLinkKind } from './kinds/import-link.ts';
import { transcribeKind } from './kinds/transcribe.ts';

export interface AcceptedJob<Input> {
  /** Everything the work needs. Stored as JSON, and every attempt starts from it. */
  readonly input: Input;
  /** Of the project that the input was taken from. */
  readonly revision: string;
  /** Shown to clients from the start. */
  readonly details: Partial<Pick<Job, 'timelineId' | 'format' | 'name' | 'totalFrames' | 'assetId'>>;
  /** Files outside the job's own folder that were made for it. They are removed when it has ended. */
  readonly leftovers: readonly string[];
}

/** The part of a job that runs in the service, which alone writes records, artifacts and projects. */
export interface JobKind<Args = JsonObject, Input = JsonObject, Result = JsonObject> {
  readonly name: string;
  /** What a key needs to cancel it: the scope of the operation that starts it. */
  readonly scope: Scope;
  /** Jobs of one lane wait for each other. */
  readonly lane: 'render' | 'analysis' | 'provider';
  readonly limits: JobLimits;
  /** Check the request and freeze what it works on. Throws an ApiError to refuse it; there is no job then. */
  accept(args: Args, signal: AbortSignal): Promise<AcceptedJob<Input>>;
  /** Extra environment for the worker. Provider keys are removed from it unless they are returned here. */
  prepare?(job: Job): Promise<NodeJS.ProcessEnv>;
  /** Loads the part that runs in the worker. */
  task(): Promise<JobTask<Input, Result>>;
  /** What an earlier commit of this job stored, if the service died before it could store the end of the job. */
  committed(job: Job): Promise<Outcome | undefined>;
  /**
   * Store the result. `folder` has the files that the task wrote, and is removed afterwards. One that has
   * to wait throws the reason of `signal` when that aborts. After a stop, the next service calls it again.
   */
  commit(job: Job, result: Result, folder: string, signal: AbortSignal): Promise<Outcome>;
  /** What clients hear about an error of the task. */
  failure(error: TaskError): JobError;
}

/**
 * The work itself, in a process of its own that may die at any moment. It only reads its input and
 * writes to `folder`, never to the library. The result is stored as JSON and handed to commit().
 */
export type JobTask<Input = JsonObject, Result = JsonObject> = (input: Input, context: {
  readonly folder: string;
  /** Stays from one attempt to the next, for what they need not do again. May hold half of a file. */
  readonly shared: string;
  update(progress: JobProgress): void;
  /** Set when an earlier attempt already sent the paid request: follow its task instead of sending another. */
  readonly paid?: PaidRequest;
  /** Must resolve before the request is sent. A job can send one. If the provider surely turned it down, throw the code "provider_refused". */
  beforePaidRequest(provider: string): Promise<void>;
  paidRequestAccepted(taskId: string): Promise<void>;
}) => Promise<Result>;

export const JOB_KINDS: ReadonlyMap<string, JobKind> = new Map([
  exportKind,
  transcribeKind,
  generateVideoKind,
  importLinkKind,
].map((kind) => [kind.name, kind as unknown as JobKind]));
