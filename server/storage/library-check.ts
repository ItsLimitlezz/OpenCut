// `occ verify`: is everything in the library that it says it has, and what does it have that
// nothing uses? It only reads, so it can run beside a service and on a copy that must not change.
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uploadNamesIn } from '../../shared/upload-refs.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { defaultRunRecoveryStorePath } from '../agent-runs/run-recovery-store-records.ts';
import { artifactFile, artifactStore } from '../headless/artifacts.ts';
import { isUsableRecord } from '../headless/records.ts';
import '../headless/registry.ts'; // Every kind of record is known only once its module has been loaded.
import { resolveUploadFile, uploadReadDirs } from '../media-dir.ts';
import { recordedMediaReferenceSource } from '../media-references.ts';
import { DEFAULT_ROOT_DIR as PLUGINS } from '../plugins/extension-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { assertSupported, libraryFormatOf } from './library-format.ts';
import { filesUnder, listUploads, MediaUsage } from './media-usage.ts';
import { DELETED_PROJECTS_KV_KEY } from './sqlite-migration.ts';
import { storePath } from './sqlite-store.ts';
import { assertNoUnfinishedRestore } from './unfinished-restore.ts';

export interface LibraryProblem {
  readonly code: 'damaged_database' | 'damaged_record' | 'project_missing' | 'project_unlisted' | 'project_unreadable'
    | 'media_missing' | 'artifact_missing';
  readonly message: string;
  readonly projectId?: string;
  /** Name of the upload, or path in the library. */
  readonly file?: string;
}

export interface UnusedUpload {
  readonly name: string;
  readonly sizeBytes: number;
}

export interface LibraryReport {
  /** Null if the database is damaged. */
  readonly libraryFormat: number | null;
  readonly projects: number;
  readonly problems: readonly LibraryProblem[];
  /** Files in the media folder that no project, version, proposal, job, chat or plugin mentions. */
  readonly unused: readonly UnusedUpload[];
}

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Run `work` on the database at `path`, unless SQLite finds damage in it. */
function readDatabase<T>(path: string, problems: LibraryProblem[], work: (db: DatabaseSync) => T): T | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    const rows = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    if (rows.length !== 1 || rows[0] !== 'ok') throw new Error(rows.slice(0, 5).join('; '));
  } catch (error) {
    db?.close();
    problems.push({
      code: 'damaged_database',
      message: `The database ${path} is damaged: ${(error as Error).message}. Restore a backup.`,
      file: path,
    });
    return undefined;
  }
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function checkProjects(rows: ReadonlyMap<string, unknown>, problems: LibraryProblem[]): number {
  const index = rows.get('projects');
  const listed = new Map((Array.isArray(index) ? index : []).filter(isObject).map(({ id, name }) => [String(id), String(name)]));
  const deleted = rows.get(DELETED_PROJECTS_KV_KEY);
  const isDeleted = (id: string) => isObject(deleted) && Object.hasOwn(deleted, id);
  const documents = [...rows].filter(([key]) => key.startsWith('project:')).map(([key, doc]) => [key.slice('project:'.length), doc] as const);
  const stored = new Set(documents.map(([id]) => id));
  for (const [projectId, name] of listed) {
    if (stored.has(projectId) || isDeleted(projectId)) continue;
    problems.push({ code: 'project_missing', message: `The project "${name}" is listed, but its content is not there.`, projectId });
  }
  for (const [projectId, doc] of documents) {
    if (isDeleted(projectId)) continue;
    const name = listed.get(projectId);
    if (name === undefined) {
      problems.push({ code: 'project_unlisted', message: `The project ${projectId} has content but is in no list, so nobody sees it.`, projectId });
    }
    if (doc !== undefined && !runProjectMigrations(doc)) {
      problems.push({ code: 'project_unreadable', message: `The project "${name ?? projectId}" cannot be opened. It is damaged or from a newer version.`, projectId });
    }
    for (const file of uploadNamesIn(doc, 'sources')) {
      if (resolveUploadFile(file)) continue;
      const original = uploadReadDirs().map((directory) => recordedMediaReferenceSource(directory, file)).find(Boolean);
      problems.push({
        code: 'media_missing',
        message: `The project "${name ?? projectId}" uses ${file}, ${original ? `but its original ${original} is gone` : 'which is not in the media folder'}.`,
        projectId,
        file,
      });
    }
  }
  return listed.size;
}

async function checkArtifacts(problems: LibraryProblem[]): Promise<void> {
  for (const projectId of await artifactStore.projectIds()) {
    for (const artifact of await artifactStore.list(projectId)) {
      const file = artifactFile(artifact);
      const info = await stat(file).catch(() => undefined);
      // Deleting one removes its record first.
      if (info?.size === artifact.sizeBytes || !await artifactStore.read(projectId, artifact.id)) continue;
      problems.push({
        code: 'artifact_missing',
        message: `The export "${artifact.name}" is ${info ? 'incomplete' : 'missing'}. Export it again.`,
        projectId,
        file,
      });
    }
  }
}

/** Throws for a newer library and for one with an unfinished restore; returns null if there is none yet. */
export async function checkLibrary(): Promise<LibraryReport | null> {
  assertNoUnfinishedRestore(runtimeProfile().rootDir);
  const path = storePath();
  if (!existsSync(path)) return null;
  const problems: LibraryProblem[] = [];
  // First, so that a file which arrives now does not count as unused.
  const uploads = await listUploads();
  const usage = new MediaUsage(uploads.map(({ name }) => name));
  const parse = (text: string, where: string): unknown => {
    try {
      const value: unknown = JSON.parse(text);
      usage.add(value);
      return value;
    } catch {
      problems.push({ code: 'damaged_record', message: `${where} is damaged.`, file: where });
      return undefined;
    }
  };

  const store = readDatabase(path, problems, (db) => {
    assertSupported(db);
    const rows = db.prepare('SELECT k, v FROM kv').all() as Array<{ k: string; v: string }>;
    return { libraryFormat: libraryFormatOf(db), rows: new Map(rows.map(({ k, v }) => [k, parse(v, `The entry ${k}`)])) };
  });
  const recovery = defaultRunRecoveryStorePath();
  if (existsSync(recovery)) readDatabase(recovery, problems, () => undefined);

  for (const file of await filesUnder(join(runtimeProfile().rootDir, 'headless'), '.json')) {
    if (basename(file) === 'cloud-media.json') continue; // Lists every file that a bucket has, used or not.
    // A running service may have removed it meanwhile.
    const text = await readFile(file, 'utf8').catch(() => undefined);
    const value = text === undefined ? undefined : parse(text, file);
    if (value !== undefined && !isUsableRecord(file, value)) {
      problems.push({ code: 'damaged_record', message: `${file} is damaged or from a newer version, so the service leaves it out.`, file });
    }
  }
  for (const file of await filesUnder(PLUGINS, '.json')) usage.add(await readFile(file, 'utf8').then(JSON.parse).catch(() => undefined));
  await checkArtifacts(problems);

  return {
    libraryFormat: store?.libraryFormat ?? null,
    projects: store ? checkProjects(store.rows, problems) : 0,
    problems,
    // Without the database nobody knows what is used.
    unused: store ? uploads.filter(({ name }) => !usage.has(name)).map(({ name, sizeBytes }) => ({ name, sizeBytes })) : [],
  };
}
