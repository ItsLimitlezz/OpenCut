// Puts a backup in the place of the library. Everything is prepared and checked in folders beside it first,
// so a damaged backup or a full disk changes nothing. What was there before is moved aside, never deleted.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256File } from '../../shared/node-content-hash.ts';
import { isPathInside } from '../directory-watch-import.ts';
import { ApiError } from '../headless/contract.ts';
import { type FrozenInput, isFinished, type Job, requeued } from '../headless/job-record.ts';
import { entriesOf } from '../headless/records.ts';
import { restoredAction, restoredQuestion, restoredRun } from '../headless/restored.ts';
import { claimLibrary } from '../headless/service-lock.ts';
import { uploadDir } from '../media-dir.ts';
import { mediaReferenceManifestPath, recordedMediaSource, writeMediaReference } from '../media-references.ts';
import { atomicWriteFile } from '../plugins/project-store-durable.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { assertSupported } from '../storage/library-format.ts';
import { checkDatabase } from '../storage/sqlite-copy.ts';
import { SQLITE_BUSY } from '../storage/sqlite-store.ts';
import { restoreJournal } from '../storage/unfinished-restore.ts';
import { accountsPath, hasAccounts } from '../web/accounts.ts';
import { ACCOUNTS, areaFolder, DATABASE, EXTRAS, folderOf, isInPlace, PUBLISHED, RUN_RECOVERY, secretFiles, sharedFolder } from './library.ts';
import type { BackupFile, Manifest, StoredObject } from './manifest.ts';
import { openRepository, type Repository } from './repository.ts';
import { finishInterruptedSwap, type Move, swapIn } from './swap.ts';

export interface RestoreRequest {
  /** Folder of the backups. Not needed to finish a restore that was interrupted. */
  readonly from?: string;
  /** Default: the newest. */
  readonly id?: string;
  /** Move the library that is there aside. */
  readonly replace: boolean;
  /** Let the machine keys of the backup work. Otherwise they are revoked. */
  readonly keepKeys: boolean;
}

export interface RestoreReport {
  readonly id: string;
  /** Whether this only finished an earlier restore, whatever else was asked for. */
  readonly wasInterrupted: boolean;
  readonly createdAt: number;
  /** Jobs that were waiting or running. The next start of the service goes on with them. */
  readonly unfinishedJobs: number;
  /** Agent runs that had not ended. They do not go on. */
  readonly unfinishedRuns: number;
  /** External actions that nobody can approve any more, and questions that need no answer. */
  readonly withdrawnRequests: number;
  readonly revokedKeys: number;
  /** Media that was imported from a path at which there is no such file here, or another one. */
  readonly brokenOriginals: ReadonlyArray<{ readonly name: string; readonly sourcePath: string }>;
  /** Media that was already missing when the backup was made. */
  readonly missing: readonly string[];
  /** Secrets that the backed up library had and this one does not. */
  readonly secrets: readonly string[];
  /** Folders with what was there before. */
  readonly replaced: readonly string[];
}

const STAGING = '.restore';
/** Of the service, and not part of a backup. */
const STAYS = /^(?:service\.lock|logs$)/;
const sidecars = (database: string) => ['-wal', '-shm', '-journal'].map((suffix) => database + suffix);

/** The new files of one folder, beside it and therefore on the same disk. */
interface Stage {
  readonly root: string;
  readonly folder: string;
  readonly aside: string;
}
function stageOf(root: string, time: string): Stage {
  return { root, folder: join(root, STAGING), aside: join(root, `replaced-${time}`) };
}
const move = ({ root, folder, aside }: Stage, path: string): Move => ({
  ...(existsSync(join(folder, path)) ? { from: join(folder, path) } : {}), to: join(root, path), aside: join(aside, path),
});

/** A program that has the library open would go on writing to the old one. A damaged database is no reason to stop. */
function assertUnused(path: string): void {
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path);
  try {
    // SQLite only allows this change when nobody else has the file open.
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = DELETE');
  } catch (error) {
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) {
      throw new ApiError('conflict', 'Another program has this library open. Close CTD Edit Studio and every occ command, then try again.');
    }
  } finally {
    db.close();
  }
}

/** Undefined for a damaged record. It is restored as it is: the service leaves it out, like before the backup. */
function recordIn<T extends object>(text: string, reviver?: (key: string, value: unknown) => unknown): T | undefined {
  try {
    const value: unknown = JSON.parse(text, reviver);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as T : undefined;
  } catch {
    return undefined;
  }
}

/** What becomes of the records of agent runs, by their kind. */
const AGENT_RECORDS: Readonly<Record<string, (record: any, now: number) => object>> = {
  actions: restoredAction, questions: restoredQuestion, 'agent-runs': restoredRun,
};
/** The kind of a record of the service. */
const kindOf = (path: string) => path.split('/')[1]!;

/** The files of the backup as they are to be on this machine. */
async function restoredText({ path }: BackupFile, text: string, now: number, mediaFolders: readonly string[]): Promise<string> {
  if (path === PUBLISHED) {
    // What this library has published since the backup must not be published again.
    const current = await readFile(join(areaFolder('library'), path), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (current === undefined) return text;
    const [before, since] = [recordIn(text), recordIn(current)];
    if (!before || !since) return before ? current : text; // The damaged one, which stops all publishing.
    return JSON.stringify({ ...before, ...since });
  }
  const restored = AGENT_RECORDS[kindOf(path)];
  if (restored) {
    const record = recordIn(text);
    const changed = record && restored(record, now);
    return changed === record ? text : JSON.stringify(changed);
  }
  if (path.startsWith('headless/jobs/')) {
    const job = recordIn<Job>(text);
    // Its processes and temporary folder belong to the original, which may still be running.
    return !job || isFinished(job) ? text : JSON.stringify({ ...requeued(job), restoredAt: now } satisfies Job);
  }
  if (!path.startsWith('headless/job-inputs/')) return text;
  const input = recordIn<FrozenInput>(text, (_key, value) => {
    const folder = typeof value === 'string' && mediaFolders.find((candidate) => value.startsWith(candidate) && /^[\\/]/.test(value.slice(candidate.length)));
    return folder ? join(uploadDir(), (value as string).slice(folder.length)) : value;
  });
  if (!Array.isArray(input?.leftovers)) return text;
  // The service removes these when the job has ended.
  return JSON.stringify({ ...input, leftovers: input.leftovers.filter((path) => isPathInside(uploadDir(), path)) });
}
const IS_CHANGED = new RegExp(`^(?:${PUBLISHED.replace('.', '\\.')}|headless/(?:jobs|job-inputs|${Object.keys(AGENT_RECORDS).join('|')})/[^/]+/[^/]+\\.json)$`);

async function stageLibrary(repository: Repository, { files, mediaFolders }: Manifest, stage: Stage, shared: Stage, now: number): Promise<{ readonly moves: Move[] } & Pick<RestoreReport, 'unfinishedJobs' | 'unfinishedRuns' | 'withdrawnRequests'>> {
  const changed: string[] = [];
  const stageFor = (path: string) => (folderOf(path) === stage.root ? stage : shared);
  for (const file of files.filter(({ area, path }) => area === 'library' && path !== ACCOUNTS)) {
    const target = join(stageFor(file.path).folder, file.path);
    if (!IS_CHANGED.test(file.path)) {
      await repository.extract(file, target, file);
      continue;
    }
    const before = await repository.readObject(file);
    const text = await restoredText(file, before, now, mediaFolders);
    if (text !== before) changed.push(kindOf(file.path));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await atomicWriteFile(target, text);
  }
  const database = join(stage.folder, DATABASE);
  await checkDatabase(database);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    assertSupported(db);
  } finally {
    db.close();
  }
  const services = new Set([...await entriesOf(join(stage.root, 'headless')), ...await entriesOf(join(stage.folder, 'headless'))]);
  const names = [
    ...[...services].filter((name) => !STAYS.test(name)).map((name) => `headless/${name}`),
    ...EXTRAS.filter((name) => name !== PUBLISHED || existsSync(join(stage.folder, name))),
    ...[RUN_RECOVERY, DATABASE].flatMap((name) => [...sidecars(name), name]),
  ];
  const count = (...kinds: string[]) => changed.filter((kind) => kinds.includes(kind)).length;
  return {
    moves: names.map((name) => move(stageFor(name), name)),
    unfinishedJobs: count('jobs'), unfinishedRuns: count('agent-runs'), withdrawnRequests: count('actions', 'questions'),
  };
}

/**
 * A backup may hold a key that was revoked after it was made, so none works unless the operator says so.
 * Even then, what this library knows about a key is newer than what the backup knows.
 */
async function stageKeys(repository: Repository, { files }: Manifest, stage: Stage, keepKeys: boolean, now: number): Promise<{ readonly moves: Move[]; readonly revokedKeys: number }> {
  const keys = new Map<string, string>();
  let revokedKeys = 0;
  for (const file of files.filter(({ area }) => area === 'keys')) {
    const text = await repository.readObject(file);
    const key = recordIn<{ revokedAt?: number }>(text);
    const isRevoked = !keepKeys && key !== undefined && key.revokedAt === undefined;
    if (isRevoked) revokedKeys += 1;
    keys.set(file.path, isRevoked ? JSON.stringify({ ...key, revokedAt: now }) : text);
  }
  if (keepKeys) for (const name of await entriesOf(areaFolder('keys'))) keys.set(name, await readFile(join(areaFolder('keys'), name), 'utf8'));
  await mkdir(join(stage.folder, 'machines'), { recursive: true, mode: 0o700 });
  for (const [name, text] of keys) await atomicWriteFile(join(stage.folder, 'machines', name), text);
  return { moves: [move(stage, 'machines')], revokedKeys };
}

/** Only where there are none yet: what this library knows about its people is newer. */
async function stageAccounts(repository: Repository, { files }: Manifest, stage: Stage): Promise<Move[]> {
  const file = files.find(({ area, path }) => area === 'library' && path === ACCOUNTS);
  if (!file || hasAccounts()) return [];
  assertUnused(accountsPath()); // This also puts what lies beside the empty database into it.
  await repository.extract(file, join(stage.folder, ACCOUNTS), file);
  return [move(stage, ACCOUNTS)];
}

/** Only adds media, and replaces what differs: a library that goes back to an older state still has most of it. */
async function stageMedia(
  repository: Repository, { files, originals }: Manifest, stage: Stage,
): Promise<{ readonly moves: Move[] } & Pick<RestoreReport, 'brokenOriginals'>> {
  const moves: Move[] = [];
  const brokenOriginals: Array<{ name: string; sourcePath: string }> = [];
  const stageFile = async (name: string, object: StoredObject & Partial<BackupFile>) => {
    const present = join(stage.root, name);
    if (existsSync(present) && await sha256File(present) === object.sha256) return;
    await repository.extract(object, join(stage.folder, name), object);
    moves.push(move(stage, name));
  };
  for (const file of files.filter(({ area }) => area === 'media')) await stageFile(file.path, file);
  for (const { name, sourcePath, sizeBytes, sha256, mtimeMs, isStored } of originals) {
    if (isStored) {
      await stageFile(name, { sizeBytes: sizeBytes!, sha256: sha256!, mtimeMs });
      continue;
    }
    const present = recordedMediaSource(stage.root, name);
    if (present && await isInPlace({ ...present, sizeBytes })) continue; // It may have been relinked since.
    await writeMediaReference(stage.folder, name, { sourcePath, sizeBytes, sha256 });
    moves.push(move(stage, mediaReferenceManifestPath('', name)));
    if (!existsSync(join(stage.root, name)) && !await isInPlace({ sourcePath, sizeBytes })) brokenOriginals.push({ name, sourcePath });
  }
  return { moves, brokenOriginals };
}

async function isOccupied(): Promise<boolean> {
  const { rootDir } = runtimeProfile();
  return existsSync(join(rootDir, DATABASE))
    || (await entriesOf(join(rootDir, 'headless'))).some((name) => !STAYS.test(name))
    || (await entriesOf(areaFolder('keys'))).length > 0;
}

export async function restoreBackup({ from, id, replace, keepKeys }: RestoreRequest): Promise<RestoreReport> {
  const { rootDir, authDir } = runtimeProfile();
  const release = claimLibrary();
  try {
    const finished = await finishInterruptedSwap<RestoreReport>();
    if (finished) return { ...finished, wasInterrupted: true };
    if (from === undefined) throw new ApiError('invalid_request', '--from is required: the folder that occ backup create --to wrote to.');
    const repository = await openRepository(from);
    const chosen = id ?? (await repository.ids())[0];
    if (chosen === undefined) throw new ApiError('not_found', `There are no backups in ${from}.`);
    const manifest = await repository.manifest(chosen);
    if (!replace && await isOccupied()) {
      throw new ApiError('conflict', `${rootDir} already has a library. To move it aside and put the backup in its place, add --replace.`);
    }
    assertUnused(join(rootDir, DATABASE));
    const now = Date.now();
    const time = new Date(now).toISOString().replace(/[-:.]/g, '');
    const [library, keys, media, shared] = [rootDir, authDir, uploadDir(), sharedFolder()].map((root) => stageOf(root, time)) as [Stage, Stage, Stage, Stage];
    const folders = [library.folder, keys.folder, media.folder, ...(shared.root === rootDir ? [] : [shared.folder])];
    const removeStaged = () => Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true })));
    await removeStaged(); // Left by a restore that was killed before it changed anything.
    try {
      for (const folder of folders) await mkdir(folder, { recursive: true, mode: 0o700 });
      const { moves: libraryMoves, ...unfinished } = await stageLibrary(repository, manifest, library, shared, now);
      const { moves: keyMoves, revokedKeys } = await stageKeys(repository, manifest, keys, keepKeys, now);
      const { moves: mediaMoves, brokenOriginals } = await stageMedia(repository, manifest, media);
      const moves = [...mediaMoves, ...keyMoves, ...await stageAccounts(repository, manifest, keys), ...libraryMoves];
      const present = new Set(secretFiles().map(({ name }) => name));
      const report: RestoreReport = {
        id: manifest.id,
        wasInterrupted: false,
        createdAt: manifest.createdAt,
        ...unfinished,
        revokedKeys,
        brokenOriginals,
        missing: manifest.missing,
        secrets: manifest.secrets.filter((name) => !present.has(name)),
        replaced: [...new Set([library, keys, media, shared].map(({ aside }) => aside))].filter((aside) => (
          moves.some((step) => isPathInside(aside, step.aside) && existsSync(step.to))
        )),
      };
      assertUnused(join(rootDir, DATABASE)); // Again, because preparing can take long.
      return await swapIn({ moves, folders, report });
    } catch (error) {
      // Once the journal is there, the prepared files are needed to finish.
      if (!existsSync(restoreJournal(rootDir))) await removeStaged();
      throw error;
    }
  } finally {
    release();
  }
}
