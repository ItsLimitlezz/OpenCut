// A recording on its way into the project. Every second goes to this browser's database, so that a closed
// window, a crash or a lost connection does not take it away. It is deleted once the project has it.
import type { RecordedRole } from './settings';

export interface TakePart {
  readonly role: RecordedRole;
  /** The type of the file, as the browser named it. */
  readonly type: string;
  /** How long after the first part this one began, in milliseconds. */
  readonly delay: number;
  /** The media in the project, once this part is there. */
  readonly assetId?: string;
}

export interface Take {
  readonly id: string;
  readonly projectId: string;
  readonly timelineId: string;
  /** Where the playhead was when it began. */
  readonly startFrame: number;
  readonly startedAt: number;
  /** How long all parts ran together, in milliseconds, without the pauses. Unknown if the window closed meanwhile. */
  readonly length?: number;
  readonly parts: readonly TakePart[];
}

const DATABASE = 'openchatcut-recordings';
const TAKES = 'takes';
const CHUNKS = 'chunks';
const lockName = (id: string): string => `openchatcut-recording:${id}`;
const chunkKey = (id: string, role: RecordedRole, index: number) => [id, role, index];

/** What the database did not take, because it is full or not available in a private window. */
const inMemory = new Map<string, Blob>();
const memoryKey = (id: string, role: RecordedRole, index: number) => chunkKey(id, role, index).join('/');

let database: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(TAKES, { keyPath: 'id' });
      request.result.createObjectStore(CHUNKS);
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

async function write(change: (takes: IDBObjectStore, chunks: IDBObjectStore) => void): Promise<void> {
  const transaction = (await open()).transaction([TAKES, CHUNKS], 'readwrite');
  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
    change(transaction.objectStore(TAKES), transaction.objectStore(CHUNKS));
  });
}

async function readAll<T>(store: string, range?: IDBKeyRange): Promise<T[]> {
  const request = (await open()).transaction(store, 'readonly').objectStore(store).getAll(range);
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T[]);
    request.onerror = () => reject(request.error);
  });
}

/** Keeps the description of a take. Without a database the take lives as long as this page. */
export const keepTake = (take: Take): Promise<boolean> => (
  write((takes) => { takes.put(take); }).then(() => true, () => false));

interface Chunk { readonly index: number; readonly data: Blob }

export async function keepChunk(id: string, role: RecordedRole, index: number, data: Blob): Promise<void> {
  try {
    await write((_, chunks) => { chunks.put({ index, data } satisfies Chunk, chunkKey(id, role, index)); });
  } catch {
    inMemory.set(memoryKey(id, role, index), data);
  }
}

export async function readPart(id: string, { role, type }: Pick<TakePart, 'role' | 'type'>): Promise<Blob> {
  const prefix = `${id}/${role}/`;
  const kept = await readAll<Chunk>(CHUNKS, IDBKeyRange.bound([id, role], [id, role, []])).catch(() => []);
  const rest = [...inMemory].filter(([key]) => key.startsWith(prefix))
    .map(([key, data]) => ({ index: Number(key.slice(prefix.length)), data }));
  const chunks = [...kept, ...rest].sort((left, right) => left.index - right.index);
  return new Blob(chunks.map(({ data }) => data), { type });
}

export async function removeTake(id: string): Promise<void> {
  for (const key of inMemory.keys()) if (key.startsWith(`${id}/`)) inMemory.delete(key);
  await write((takes, chunks) => {
    takes.delete(id);
    chunks.delete(IDBKeyRange.bound([id], [id, []]));
  }).catch(() => undefined);
}

/** Holds a take for this window, so that no other one offers it as left behind. The result lets go of it. */
export function holdTake(id: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>();
  void navigator.locks?.request(lockName(id), () => promise).catch(() => undefined);
  return resolve;
}

/** The recordings that no open window works on, the newest first. */
export async function listLeftTakes(): Promise<Take[]> {
  const takes = await readAll<Take>(TAKES).catch(() => []);
  if (!takes.length) return takes;
  const { held = [] } = await navigator.locks.query();
  const locks = new Set(held.map(({ name }) => name));
  return takes.filter(({ id }) => !locks.has(lockName(id))).sort((left, right) => right.startedAt - left.startedAt);
}
