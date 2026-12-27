// Which files of the media folder something in the library still uses. Everything that is stored is read as it
// is, so what a newer version wrote or what is damaged counts too. In doubt a file counts as used.
import { existsSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation.ts';
import { uploadNamesIn } from '../../shared/upload-refs.ts';
import { defaultRunRecoveryStorePath } from '../agent-runs/run-recovery-store-records.ts';
import { entriesOf } from '../headless/records.ts';
import { uploadReadDirs } from '../media-dir.ts';
import { listMediaReferences, mediaReferenceManifestPath, recordedMediaReferenceSource } from '../media-references.ts';
import { DEFAULT_ROOT_DIR as PLUGINS } from '../plugins/extension-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { storePath } from './sqlite-store.ts';

/** Entry of the project store with the media of deleted projects, which nobody uses but which stays for a while. */
export const PURGED_MEDIA_KEY = 'purged-media:v1';
export const DAY_MS = 24 * 60 * 60 * 1000;
const WORK_MS = 50;

export interface StoredUpload {
  readonly name: string;
  /** What deleting it frees: nothing for one that only names a file elsewhere. */
  readonly sizeBytes: number;
  readonly changedAt: number;
  readonly isReference: boolean;
}

/**
 * Files made from another one share its name up to here: clip.mov, clip.normalized.mp4, clip.preview.jpg. So
 * does the proof of the rights to music: song.m4a.license.json.
 */
export function stemOf(name: string): string {
  const media = name.replace(/\.license\.json$/, '');
  return media.slice(0, media.length - extname(media).length).replace(/\.(?:normalized|alpha|preview)$/, '');
}

/** Every file that uploads can be read from. A name can stand for a file elsewhere. */
export async function listUploads(): Promise<StoredUpload[]> {
  const found = new Map<string, StoredUpload>();
  const add = (name: string, info: { size: number; mtimeMs: number; ctimeMs: number }, isReference: boolean) => {
    const known = found.get(name);
    found.set(name, {
      name,
      sizeBytes: (known?.sizeBytes ?? 0) + info.size,
      // A file that was copied or linked here keeps the time of its original, but not this one.
      changedAt: Math.max(known?.changedAt ?? 0, info.mtimeMs, info.ctimeMs),
      isReference: isReference && known?.isReference !== false,
    });
  };
  for (const directory of uploadReadDirs()) {
    for (const name of await entriesOf(directory)) {
      if (name.startsWith('.')) continue; // Caches, unfinished files and the references below.
      const info = await stat(join(directory, name)).catch(() => undefined);
      if (info?.isFile()) add(name, info, false);
    }
    for (const { name } of await listMediaReferences(directory)) {
      const info = await stat(mediaReferenceManifestPath(directory, name)).catch(() => undefined);
      if (info) add(name, { ...info, size: 0 }, true);
    }
  }
  return [...found.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/** Whether nobody has stored anything under this name since yesterday. */
export async function isOldUpload(name: string): Promise<boolean> {
  const paths = uploadReadDirs().flatMap((directory) => [join(directory, name), mediaReferenceManifestPath(directory, name)]);
  const files = await Promise.all(paths.map((path) => stat(path).catch(() => undefined)));
  return files.every((info) => !info || Math.max(info.mtimeMs, info.ctimeMs) <= Date.now() - DAY_MS);
}

/** The files under `folder` with one of these endings, at any depth. A folder may go meanwhile. */
export async function filesUnder(folder: string, ...endings: string[]): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const found = await Promise.all(entries.map((entry) => {
    const path = join(folder, entry.name);
    return entry.isDirectory() ? filesUnder(path, ...endings) : entry.isFile() && endings.includes(extname(entry.name)) ? [path] : [];
  }));
  return found.flat();
}

/** Undoes the escapes of JSON inside a text and those of an address. */
const plain = (text: string): string => text
  .replace(/\\u([\da-f]{4})|\\(.)/gi, (_, code?: string, char?: string) => char ?? String.fromCharCode(parseInt(code!, 16)))
  .replace(/(?:%[\da-f]{2})+/gi, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });

/** Longer than any file name, also with every byte escaped. */
const NAME_ROOM = 1600;
const MAX_SEEN = 100_000;

/** Collects which of some files the values that it is shown mention. */
export class MediaUsage {
  private readonly names: ReadonlySet<string>;
  private readonly stems: ReadonlySet<string>;
  private readonly lengths: readonly number[];
  private readonly used = new Set<string>();
  private readonly seen = new Set<string>();

  constructor(names: Iterable<string>) {
    this.names = new Set(names);
    this.stems = new Set([...this.names].map(stemOf));
    this.lengths = [...new Set([...this.stems].map(({ length }) => length))];
  }

  has(name: string): boolean { return this.used.has(stemOf(name)); }

  /** A name as it is in the media folder. */
  addName(name: string): void { this.used.add(stemOf(name)); }

  /** Parsed JSON. */
  add(value: unknown): void {
    const values = [value];
    for (const next of values) { // Also reaches what the loop adds.
      if (typeof next === 'string') this.look(next);
      else if (next !== null && typeof next === 'object') {
        for (const [key, entry] of Object.entries(next)) {
          this.look(key);
          values.push(entry);
        }
      }
    }
  }

  /** Text that should be JSON. */
  addStored(text: string): void {
    let value: unknown = text;
    try { value = JSON.parse(text); } catch { /* Damaged. What it says still counts. */ }
    this.add(value);
  }

  private look(text: string): void {
    if (this.seen.has(text)) return;
    if (this.names.has(text)) this.addName(text);
    if (!text.includes('uploads')) return;
    // Versions of a project repeat most of it.
    if (text.length <= NAME_ROOM && this.seen.size < MAX_SEEN) this.seen.add(text);
    for (const name of uploadNamesIn(text)) this.addName(name);
    // Inside code or a sentence nothing says where a name with spaces ends, so every file that fits counts.
    for (const { 0: { length }, index } of text.matchAll(/uploads(?:\\*[/\\]|%2f)/gi)) {
      const rest = text.slice(index + length, index + length + NAME_ROOM);
      for (const name of new Set([rest, plain(rest)])) {
        for (const size of this.lengths) {
          const stem = name.slice(0, size);
          if (this.stems.has(stem) && !/^[\p{L}\p{N}_-]/u.test(name.slice(size))) this.used.add(stem);
        }
      }
    }
  }
}

/** Reads rows one by one and lets others work in between. The database may be large. */
async function readRows(path: string, work: (db: DatabaseSync) => Iterable<unknown>): Promise<void> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN'); // All as it was at one moment.
    let since = Date.now();
    for (const _row of work(db)) {
      if (Date.now() - since < WORK_MS) continue;
      await nextTurn();
      since = Date.now();
    }
  } finally {
    db.close();
  }
}

/** Null when the file is gone: a running service removes some all the time. */
const textOf = (file: string): Promise<string | null> => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

/** That a project received a file does not mean that it uses it. Only a new one may still wait for its place in the project. */
function isOldReceipt(kind: string, text: string): boolean {
  if (kind !== 'web-media') return false;
  try {
    const { createdAt } = JSON.parse(text) as { createdAt?: unknown };
    return typeof createdAt === 'number' && createdAt < Date.now() - DAY_MS;
  } catch {
    return false;
  }
}

/**
 * Shows `usage` everything that the library has: all projects, also those in the trash, with their versions,
 * chats and proposals, the records of the service about jobs, uploads and agents, and the extensions.
 * With a project only what belongs to it. Throws when something cannot be read, because then nobody knows.
 */
export async function scanLibrary(usage: MediaUsage, projectId?: string): Promise<void> {
  await readRows(storePath(), function* (db) {
    const read = db.prepare('SELECT v FROM kv WHERE k = ?');
    for (const { k } of db.prepare('SELECT k FROM kv').all() as Array<{ k: string }>) {
      if (k === PURGED_MEDIA_KEY || (projectId !== undefined && projectIdFromProjectStoreKey(k) !== projectId)) continue;
      const row = read.get(k) as { v: string } | undefined;
      if (row) usage.addStored(row.v);
      yield k;
    }
  });
  const records = join(runtimeProfile().rootDir, 'headless');
  for (const file of await filesUnder(records, '.json', '.tmp')) {
    const [kind, owner] = relative(records, file).split(sep);
    if (kind!.startsWith('cloud-media.json')) continue; // Lists every file that a bucket has, used or not.
    if (projectId !== undefined && owner !== projectId) continue;
    const text = await textOf(file);
    if (text !== null && (projectId !== undefined || !isOldReceipt(kind!, text))) usage.addStored(text);
  }
  if (projectId !== undefined) return;
  for (const file of await filesUnder(PLUGINS, '.json', '.tmp')) usage.addStored(await textOf(file) ?? '');
  if (existsSync(defaultRunRecoveryStorePath())) {
    await readRows(defaultRunRecoveryStorePath(), function* (db) {
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
        for (const row of db.prepare(`SELECT * FROM "${name}"`).iterate()) {
          for (const value of Object.values(row)) if (typeof value === 'string') usage.addStored(value);
          yield name;
        }
      }
    });
  }
  // The original of a reference may be another upload.
  for (const directory of uploadReadDirs()) {
    for (const { name } of await listMediaReferences(directory)) {
      const original = recordedMediaReferenceSource(directory, name);
      if (original && uploadReadDirs().includes(dirname(original))) usage.addName(basename(original));
    }
  }
}
