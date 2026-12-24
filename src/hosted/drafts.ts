// Changes that the server does not have yet. They stay in this browser until it confirms them, over a lost
// connection, a crash and a restart. ownStorage.ts keeps them apart for each person.
import type { ProjectDoc } from '../editor/types';

export interface Draft {
  readonly projectId: string;
  /** The window that made the changes. */
  readonly clientId: string;
  readonly name: string;
  readonly doc: ProjectDoc;
  /** What the server had when these changes were made. */
  readonly baseRevision: string;
  /** What the server has if it received a save whose answer got lost. */
  readonly sentRevisions: readonly string[];
  readonly savedAt: number;
}

export interface DraftStore {
  /** The newest draft of a project that no open window works on, or the one of this window. */
  find(projectId: string, clientId: string): Promise<Draft | null>;
  put(draft: Draft): Promise<void>;
  remove(projectId: string, clientId: string): Promise<void>;
}

/** A project whose changes are only in this browser, and in no open window. */
export type LeftBehind = Pick<Draft, 'projectId' | 'name'>;

const STORE = 'drafts';
const CLIENT_ID = 'openchatcut-window';
const lockName = (clientId: string): string => `openchatcut-window:${clientId}`;

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('openchatcut-drafts', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: ['projectId', 'clientId'] });
    };
    request.onsuccess = () => {
      request.result.onclose = () => { database = undefined; };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

async function write(change: (store: IDBObjectStore) => void): Promise<void> {
  const transaction = (await open()).transaction(STORE, 'readwrite');
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    change(transaction.objectStore(STORE));
  });
}

async function read(range?: IDBKeyRange): Promise<Draft[]> {
  const store = (await open()).transaction(STORE, 'readonly').objectStore(STORE);
  return settled(store.getAll(range)) as Promise<Draft[]>;
}

/** The drafts that no open window works on, except perhaps the given one. */
async function withoutWindow(drafts: Draft[], clientId?: string): Promise<Draft[]> {
  const { held = [] } = await navigator.locks.query();
  const windows = new Set(held.map(({ name }) => name));
  return drafts.filter((draft) => draft.clientId === clientId || !windows.has(lockName(draft.clientId)));
}

/** For the project list. `clientId` is this window, which has no project open while it shows the list. */
export async function listLeftBehind(clientId: string): Promise<LeftBehind[]> {
  const drafts = await withoutWindow(await read(), clientId);
  return [...new Map(drafts.map(({ projectId, name }) => [projectId, { projectId, name }])).values()];
}

export const browserDrafts: DraftStore = {
  async find(projectId, clientId) {
    const drafts = await withoutWindow(await read(IDBKeyRange.bound([projectId], [projectId, []])), clientId);
    return drafts
      .sort((left, right) => right.savedAt - left.savedAt)[0] ?? null;
  },
  put: (draft) => write((store) => { store.put(draft); }),
  remove: (projectId, clientId) => write((store) => { store.delete([projectId, clientId]); }),
};

/** Holds the lock until the window closes. */
function lockWindow(clientId: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    navigator.locks.request(lockName(clientId), { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise<void>(() => undefined) : undefined;
    }).catch(reject);
  });
}

const RELOAD_TRIES = 5;

async function identify(): Promise<string> {
  const earlier = sessionStorage.getItem(CLIENT_ID);
  // After a reload the lock of the old page can take a moment to go. A duplicated tab also starts with the
  // id of the first one, which keeps its lock.
  for (let tries = 0; earlier && tries < RELOAD_TRIES; tries += 1) {
    if (await lockWindow(earlier)) return earlier;
    await new Promise((resolve) => { setTimeout(resolve, 100); });
  }
  const id = crypto.randomUUID();
  await lockWindow(id);
  sessionStorage.setItem(CLIENT_ID, id);
  return id;
}

let clientId: Promise<string> | undefined;

/** Names this window to the server and in its drafts. It stays the same over a reload. */
export function windowId(): Promise<string> {
  clientId ??= identify();
  return clientId;
}
