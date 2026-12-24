// Work on whole project documents for the web editor, in a thread of its own: reading, comparing and storing
// a project with thousands of clips takes seconds, and everybody else would wait for them.
// document-worker.ts is the other side, document-tasks.ts does the work.
import { Worker } from 'node:worker_threads';
import { withSerializedProjectStore } from '../plugins/project-store.ts';
import { ApiError, type JsonObject } from './contract.ts';
import type { DocumentTasks } from './document-tasks.ts';

/** `args` is for the function of this name in document-tasks.ts. */
export interface TaskMessage { readonly id: number; readonly task: string; readonly args: unknown }
/** The answer to an ask message. */
export interface AnswerMessage { readonly id: number; readonly answer: { readonly error?: TaskError } }

export interface TaskError {
  /** Of an ApiError, which the caller sees as it is. */
  readonly api?: { readonly code: ApiError['code']; readonly message: string; readonly details?: JsonObject };
  /** Of any other error. */
  readonly stack?: string;
  readonly code?: unknown;
  readonly errcode?: unknown;
}

export type WorkerReply =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: TaskError }
  /** Before a write: all others in this process wait without blocking it. The answer comes when it is this task's turn. */
  | { readonly id: number; readonly ask: 'turn' }
  /** Whether the person may use this part of a document. */
  | { readonly id: number; readonly ask: 'approval'; readonly part: unknown };

export function toTaskError(error: unknown): TaskError {
  if (error instanceof ApiError) return { api: { code: error.code, message: error.message, details: error.details } };
  const { stack, code, errcode, cause } = Object(error) as Error & { code?: unknown; errcode?: unknown };
  return { ...toPlainCodes(cause), ...toPlainCodes({ code, errcode }), stack: stack ?? String(error) };
}

function toPlainCodes(error: unknown): Pick<TaskError, 'code' | 'errcode'> {
  const { code, errcode } = Object(error) as { code?: unknown; errcode?: unknown };
  return { ...(code === undefined ? {} : { code: String(code) }), ...(errcode === undefined ? {} : { errcode: Number(errcode) }) };
}

export function fromTaskError({ api, stack, code, errcode }: TaskError): Error {
  if (api) return new ApiError(api.code, api.message, api.details);
  return Object.assign(new Error('a document task failed'), { stack, code, errcode });
}

type TaskName = keyof DocumentTasks;
type TaskResult<Name extends TaskName> = Awaited<ReturnType<DocumentTasks[Name]>>;

interface Pending {
  readonly finished: PromiseWithResolvers<unknown>;
  readonly approve?: (part: unknown) => Promise<void>;
}

const pending = new Map<number, Pending>();
let lastId = 0;
let worker: Worker | undefined;

// The bundle has the service in one file, with the worker beside it. Every build has an id, sources have none.
const WORKER = new URL(import.meta.url.endsWith('.ts') ? './document-worker.ts' : './document-worker.mjs', import.meta.url);

function startWorker(): Worker {
  const started = new Worker(WORKER, { workerData: process.env.OCC_BUILD_ID });
  const fail = (error: unknown) => {
    if (worker !== started) return;
    worker = undefined; // The next task starts another one.
    for (const { finished } of pending.values()) finished.reject(error);
    pending.clear();
  };
  started.on('message', (reply: WorkerReply) => receive(started, reply));
  started.on('error', fail);
  started.on('exit', (code) => fail(new Error(`the document worker ended with code ${code}`)));
  return started;
}

function receive(from: Worker, reply: WorkerReply): void {
  const task = pending.get(reply.id);
  if (!task) return;
  if ('result' in reply) return task.finished.resolve(reply.result);
  if ('error' in reply) return task.finished.reject(fromTaskError(reply.error));
  const answer = (error?: TaskError) => from.postMessage({ id: reply.id, answer: { error } } satisfies AnswerMessage);
  if (reply.ask === 'turn') {
    void withSerializedProjectStore(async () => {
      answer();
      await task.finished.promise.catch(() => undefined);
    });
    return;
  }
  void Promise.resolve(task.approve?.(reply.part)).then(() => answer(), (error: unknown) => answer(toTaskError(error)));
}

/** `approve` is asked about new parts of a document and rejects to refuse them. */
export async function runDocumentTask<Name extends TaskName>(
  task: Name,
  args: Parameters<DocumentTasks[Name]>[0],
  approve?: Pending['approve'],
): Promise<TaskResult<Name>> {
  worker ??= startWorker();
  const id = lastId += 1;
  const finished = Promise.withResolvers<unknown>();
  pending.set(id, { finished, approve });
  worker.ref(); // Only while there is work, so that the service can end.
  worker.postMessage({ id, task, args } satisfies TaskMessage);
  try {
    return await finished.promise as TaskResult<Name>;
  } finally {
    pending.delete(id);
    if (!pending.size) worker?.unref();
  }
}
