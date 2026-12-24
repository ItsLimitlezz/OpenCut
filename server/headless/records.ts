// Small JSON records (uploads, proposals, jobs, artifacts) kept beside the project
// library: one private file per record, replaced atomically, grouped by project so
// a lookup can never cross into another one.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from '../plugins/project-store-durable.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import type { JsonObject } from './contract.ts';
import { PROJECT_ID_PATTERN, RECORD_ID } from './schema.ts';

const PROJECT_ID = new RegExp(PROJECT_ID_PATTERN);
/** The folder of each kind of record. */
const roots: string[] = [];

export interface StoredRecord {
  readonly id: string;
  readonly projectId: string;
  /** Milliseconds since the Unix epoch, like every time in this API. */
  readonly createdAt: number;
}

interface RecordStore<T extends StoredRecord> {
  /** Private directory for this project's records and any files that belong to them. */
  directory(projectId: string): string;
  read(projectId: string, id: string): Promise<T | null>;
  /** By file name, so that a damaged record still counts. */
  ids(projectId: string): Promise<string[]>;
  /** Newest first. */
  list(projectId: string): Promise<T[]>;
  /** Every project that has records, for start-up recovery. */
  projectIds(): Promise<string[]>;
  write(record: T): Promise<void>;
  remove(projectId: string, id: string): Promise<void>;
}

/** The names in a folder; none if there is no such folder yet. */
export async function entriesOf(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function projectsIn(root: string): Promise<string[]> {
  return (await entriesOf(root)).filter((name) => PROJECT_ID.test(name));
}

/** `parse` checks the fields read back from disk and returns null for an unusable record. */
export function recordStore<T extends StoredRecord>(
  kind: string,
  parse: (value: JsonObject) => T | null,
): RecordStore<T> {
  const root = join(runtimeProfile().rootDir, 'headless', kind);
  roots.push(root);

  function directory(projectId: string): string {
    if (!PROJECT_ID.test(projectId)) throw new Error('invalid project id');
    return join(root, projectId);
  }

  function pathOf(projectId: string, id: string): string {
    if (!RECORD_ID.test(id)) throw new Error('invalid record id');
    return join(directory(projectId), `${id}.json`);
  }

  async function read(projectId: string, id: string): Promise<T | null> {
    let text: string;
    try {
      text = await readFile(pathOf(projectId, id), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      value = null;
    }
    const record = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? parse(value as JsonObject)
      : null;
    if (record?.id === id && record.projectId === projectId) return record;
    console.error(`[headless] ignoring unreadable ${kind} record ${id}`);
    return null;
  }

  async function ids(projectId: string): Promise<string[]> {
    return (await entriesOf(directory(projectId)))
      .filter((name) => name.endsWith('.json') && RECORD_ID.test(name.slice(0, -5)))
      .map((name) => name.slice(0, -5));
  }

  return {
    directory,
    read,
    ids,
    async list(projectId) {
      const records = await Promise.all((await ids(projectId)).map((id) => read(projectId, id)));
      return records
        .filter((record): record is Awaited<T> => record !== null)
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
    },
    projectIds: () => projectsIn(root),
    async write(record) {
      const path = pathOf(record.projectId, record.id);
      await mkdir(directory(record.projectId), { recursive: true, mode: 0o700 });
      await atomicWriteFile(path, JSON.stringify(record), { mode: 0o600 });
    },
    async remove(projectId, id) {
      await rm(pathOf(projectId, id), { force: true });
    },
  };
}

/** Remove a file or folder that nothing needs any more. One that resists stays: no reason to stop or to refuse anything. */
export async function removeLeftover(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch((error: unknown) => {
    console.error('[headless] could not remove old files:', error);
  });
}

/** Remove the halves of records that an interrupted service was writing. Only before anything is written. */
export async function removeUnfinishedRecords(): Promise<void> {
  for (const root of roots) {
    for (const directory of (await projectsIn(root)).map((projectId) => join(root, projectId))) {
      const unfinished = (await entriesOf(directory)).filter((name) => name.endsWith('.tmp'));
      await Promise.all(unfinished.map((name) => removeLeftover(join(directory, name))));
    }
  }
}

/** Remove the files and folders that an interrupted service left without the record whose id begins their name. */
export async function removeUnrecordedFiles<T extends StoredRecord>(store: RecordStore<T>): Promise<void> {
  for (const projectId of await store.projectIds()) {
    const recorded = await store.ids(projectId);
    for (const name of await entriesOf(store.directory(projectId))) {
      const id = name.slice(0, 36);
      if (!RECORD_ID.test(id) || recorded.includes(id)) continue;
      await removeLeftover(join(store.directory(projectId), name));
    }
  }
}

/** Remove everything these projects have here, files included. */
export async function removeRecordsOf(projectIds: readonly string[]): Promise<void> {
  for (const projectId of projectIds.filter((id) => PROJECT_ID.test(id))) {
    await Promise.all(roots.map((root) => removeLeftover(join(root, projectId))));
  }
}
