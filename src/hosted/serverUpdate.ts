// What the button "Update server" knows and does. One state for all of the page, because the mark at the
// account and the dialog show the same.
import { useSyncExternalStore } from 'react';
import { SERVER_UPDATE_PATH, type ServerUpdate, type ServerUpdateAction } from '../../shared/hosted-editor';
import { hostedHeaders, OperationError } from './headlessClient';
import { within } from './patience';
import { messageOf } from './retry';

export interface UpdateState {
  readonly status: ServerUpdate | null;
  /** The commit that an update replaces. While it is set, the server may be away. */
  readonly from: string | null;
  readonly result: 'done' | 'overdue' | null;
  readonly error: string | null;
}

const POLL_MS = 2000;
const ANSWER_MS = 10_000;
/** Longer than the helper needs, also with a large library to back up. */
const OVERDUE_MS = 45 * 60_000;

let state: UpdateState = { status: null, from: null, result: null, error: null };
const listeners = new Set<() => void>();
function change(next: Partial<UpdateState>): void {
  state = { ...state, ...next };
  listeners.forEach((notify) => { notify(); });
}
export const updateState = (): UpdateState => state;
export function useServerUpdate(): UpdateState {
  return useSyncExternalStore((notify) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, updateState, updateState);
}

async function request(action?: ServerUpdateAction): Promise<ServerUpdate> {
  const response = await fetch(SERVER_UPDATE_PATH, {
    headers: { ...hostedHeaders(), ...(action ? { 'Content-Type': 'application/json' } : {}) },
    cache: 'no-store',
    signal: within(ANSWER_MS),
    ...(action ? { method: 'POST', body: JSON.stringify({ action }) } : {}),
  }).catch((error: unknown) => { throw new OperationError('offline', String(error)); });
  const reply = await response.json().catch(() => null) as (ServerUpdate & { code?: string; error?: string }) | null;
  if (response.ok && reply) return reply;
  throw new OperationError(reply?.code ?? 'offline', reply?.error ?? `The server did not answer (${response.status}).`);
}

let following = false;
const pause = () => new Promise((resolve) => { setTimeout(resolve, POLL_MS); });

/** Until the helper is idle again. During an update the server goes away and comes back, which is no error. */
async function follow(): Promise<void> {
  if (following) return;
  following = true;
  const end = Date.now() + OVERDUE_MS;
  try {
    for (;;) {
      await pause();
      const { from } = state;
      const status = await request().catch((error: unknown) => {
        if (from === null) throw error;
        return null;
      });
      if (status?.helper && status.phase === 'idle') {
        const isDone = from !== null && status.installed?.commit !== from;
        return change({ status, from: null, result: isDone ? 'done' : null });
      }
      if (status && from === null) change({ status });
      if (Date.now() > end) return change({ from: null, result: 'overdue' });
    }
  } catch (error) {
    change({ from: null, error: messageOf(error) });
  } finally {
    following = false;
  }
}

function take(status: ServerUpdate): void {
  const from = status.phase === 'updating' ? state.from ?? status.installed?.commit ?? '' : null;
  change({ status, from, error: null });
  if (status.phase !== 'idle') void follow();
}

export async function loadUpdate(): Promise<void> {
  if (following) return;
  // Without an answer there is nothing to show. The dialog asks again and says so.
  try { take(await request()); } catch (error) { change({ error: messageOf(error) }); }
}

export async function askForUpdate(action: ServerUpdateAction): Promise<void> {
  if (following) return;
  change({ result: null, error: null });
  try { take(await request(action)); } catch (error) { change({ from: null, error: messageOf(error) }); }
}
