// What an agent run waits for: a decision about an edit or an external action, or an answer to a
// question. Each is a record that belongs to one tool call of the run, so a run that goes on after a
// crash and makes the call again finds what it already asked instead of asking twice.
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { ApiError, type Actor } from './contract.ts';
import { withLock } from './lock.ts';
import type { recordStore, StoredRecord } from './records.ts';

export interface ToolCall {
  readonly runId: string;
  readonly toolCallId: string;
}

export interface AgentRequest extends StoredRecord, ToolCall {
  readonly status: string;
  readonly createdBy: Actor;
}

const MAX_PENDING = 50;
const KEEP_CLOSED = 200;
/** Lists load every request of a project. */
const MAX_BYTES = 64 * 1024;

/** Spread into the properties of an operation that lists requests. */
export const RUN_ID = { type: 'string', minLength: 1, maxLength: 200, description: 'Only what this agent run asked for.' };

/** The same call always gets the same id. */
export function requestIdOf(kind: 'edit' | 'action' | 'question' | 'job', projectId: string, { runId, toolCallId }: ToolCall): string {
  const hex = createHash('sha256').update(JSON.stringify([kind, projectId, runId, toolCallId])).digest('hex');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
}

/**
 * The model may reuse a call id for something else. It must not get the answer to an earlier request.
 * Compared as records keep them: without the properties that are undefined.
 */
export function assertSameRequest(earlier: readonly unknown[], now: readonly unknown[]): void {
  const stored = (values: readonly unknown[]): unknown => JSON.parse(JSON.stringify(values));
  if (!isDeepStrictEqual(stored(earlier), stored(now))) {
    throw new ApiError('conflict', 'This tool call already asked for something else. Use a new toolCallId.');
  }
}

/** Store a new request if there is room, and forget the oldest closed ones. */
export async function storeRequest<T extends AgentRequest>(
  store: ReturnType<typeof recordStore<T>>,
  request: T,
  isOpen: (request: T) => boolean,
): Promise<void> {
  const { projectId } = request;
  if (Buffer.byteLength(JSON.stringify(request)) > MAX_BYTES) {
    throw new ApiError('invalid_request', `This is larger than ${MAX_BYTES / 1024} KiB. Make it shorter.`);
  }
  await withLock(`requests:${store.directory(projectId)}`, async () => {
    const existing = await store.list(projectId);
    const closed = existing.filter((other) => !isOpen(other));
    if (existing.length - closed.length >= MAX_PENDING) {
      throw new ApiError('conflict', `This project already has ${MAX_PENDING} requests of this kind that wait for somebody. Decide about some first.`);
    }
    await store.write(request);
    await Promise.all(closed.slice(KEEP_CLOSED).map(({ id }) => store.remove(projectId, id))).catch((error: unknown) => {
      console.error('[headless] could not tidy up old requests:', error);
    });
  });
}

/** How many requests of these projects wait for somebody. */
export async function countPending<T extends StoredRecord & { readonly status: string }>(
  store: Pick<ReturnType<typeof recordStore<T>>, 'list'>,
  projectIds: readonly string[],
): Promise<number> {
  let pending = 0;
  for (const projectId of projectIds) {
    pending += (await store.list(projectId)).filter(({ status }) => status === 'pending').length;
  }
  return pending;
}

const changes = new EventEmitter().setMaxListeners(0);

/** Call after storing a change for which a run may be waiting. */
export function announceChange(id: string): void {
  changes.emit(id);
}

/** What `read` returns as soon as `isSettled`. Rejects when `signal` aborts; the request stays as it is. */
export async function waitForChange<T>(
  id: string,
  read: () => Promise<T>,
  isSettled: (value: T) => boolean,
  signal: AbortSignal,
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    const listening = new AbortController();
    // Before reading, or a change right after it would go unnoticed.
    const changed = once(changes, id, { signal: AbortSignal.any([signal, listening.signal]) });
    changed.catch(() => undefined);
    try {
      const value = await read();
      if (isSettled(value)) return value;
      await changed;
    } finally {
      listening.abort();
    }
  }
}

/** Nobody can decide any more about what this run was still waiting for. */
export async function withdrawRequests<T extends AgentRequest>(
  kind: 'action' | 'question',
  store: ReturnType<typeof recordStore<T>>,
  projectId: string,
  runId: string,
): Promise<void> {
  for (const { id, ...listed } of await store.list(projectId)) {
    if (listed.runId !== runId || listed.status !== 'pending') continue;
    await withLock(`${kind}:${id}`, async () => {
      const request = await store.read(projectId, id);
      if (request?.status !== 'pending') return;
      await store.write({ ...request, status: 'withdrawn' });
      announceChange(id);
    });
  }
}
