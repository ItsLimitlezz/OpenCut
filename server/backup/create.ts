// Makes a backup, also while the service works. The records of the service and the database must fit
// together, so both are taken at one moment; the files they name do not change, only come and go.
import { existsSync, realpathSync } from 'node:fs';
import { realpath, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import appPackage from '../../package.json' with { type: 'json' };
import { sha256File } from '../../shared/node-content-hash.ts';
import { uploadNamesIn } from '../../shared/upload-refs.ts';
import { isPathInside } from '../directory-watch-import.ts';
import { ApiError } from '../headless/contract.ts';
import { uploadReadDirs } from '../media-dir.ts';
import { resolveMediaReference } from '../media-references.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { copyDatabase, pinDatabase } from '../storage/sqlite-copy.ts';
import { readAuthoritativeImportReceipt, RECEIPT_PHASE } from '../storage/sqlite-migration.ts';
import { assertNoUnfinishedRestore } from '../storage/unfinished-restore.ts';
import { accountsPath, copyAccounts } from '../web/accounts.ts';
import { ACCOUNTS, areaFolder, DATABASE, extraFiles, folderOf, libraryMedia, type LibraryMedia, readServiceFiles, recordKey, secretFiles, type ServiceFiles } from './library.ts';
import type { BackupFile, Manifest, Original } from './manifest.ts';
import { type FileState, openRepository, type Repository } from './repository.ts';

const CAPTURE_ATTEMPTS = 10;
/** An export links to the folders of originals, under names that only this machine has. */
const LINK = /\/media\/uploads\/(export-references\/[0-9a-f-]{36}\/[^"/?#]+)/g;

export interface BackupRequest {
  /** Folder of the backups. */
  readonly to: string;
  /** Also store the media that was imported from where it is. */
  readonly withOriginals: boolean;
}

interface Capture extends ServiceFiles {
  readonly database: DatabaseSync;
  /** The originals behind the links in the inputs of exports, by address. */
  readonly linked: ReadonlyMap<string, string>;
}

const isInput = (key: string) => key.startsWith('library:headless/job-inputs/');

function linkedOriginals(records: ServiceFiles['records']): Map<string, string> {
  const linked = new Map<string, string>();
  for (const [key, text] of records) {
    if (!isInput(key)) continue;
    for (const [address, link] of text.matchAll(LINK)) {
      const file = uploadReadDirs().map((folder) => join(folder, decodeURIComponent(link!))).find(existsSync);
      if (file) linked.set(address, realpathSync(file));
    }
  }
  return linked;
}

/** The records of the service and the database as they were at the same moment. Close the database. */
async function capture(): Promise<Capture> {
  for (let attempt = 1; attempt <= CAPTURE_ATTEMPTS; attempt += 1) {
    const before = await readServiceFiles();
    const database = pinDatabase(join(areaFolder('library'), DATABASE));
    try {
      // Before the second look: an export that ends removes its links, but only after it has changed its record.
      const linked = linkedOriginals(before.records);
      const { records } = await readServiceFiles();
      if (isDeepStrictEqual(records, before.records)) return { ...before, database, linked };
    } catch (error) {
      database.close();
      throw error;
    }
    database.close();
    await delay(50 * attempt);
  }
  throw new ApiError('conflict', 'The service keeps changing its records, so a backup would not fit together. Try again when it is less busy.');
}

/** Store the pinned database and look at what it holds. */
async function storeDatabase(repository: Repository, database: DatabaseSync): Promise<{ readonly file: BackupFile; readonly libraryFormat: number; readonly used: Set<string> }> {
  const path = await repository.temporary();
  try {
    await copyDatabase(database, path);
    const copy = new DatabaseSync(path);
    const used = new Set<string>();
    let libraryFormat: number;
    try {
      if (readAuthoritativeImportReceipt(copy)?.phase !== RECEIPT_PHASE) {
        throw new ApiError('conflict', 'This library is from an old version. Start the service on it once, then make the backup.');
      }
      libraryFormat = (copy.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      for (const { v } of copy.prepare("SELECT v FROM kv WHERE k LIKE 'project:%' OR k LIKE 'versions:%'").iterate() as Iterable<{ v: string }>) {
        for (const name of uploadNamesIn(JSON.parse(v), 'sources')) used.add(name);
      }
      copy.exec('PRAGMA journal_mode = DELETE'); // One file, without a WAL beside it.
    } finally {
      copy.close();
    }
    const file = (await repository.putFile(path))!;
    return { file: { area: 'library', path: DATABASE, ...file, mode: 0o600 }, libraryFormat, used };
  } finally {
    await rm(path, { force: true });
  }
}

async function storeAccounts(repository: Repository): Promise<BackupFile[]> {
  if (!existsSync(accountsPath())) return [];
  const path = await repository.temporary();
  try {
    await copyAccounts(path);
    return [{ area: 'library', path: ACCOUNTS, ...(await repository.putFile(path))!, mode: 0o600 }];
  } finally {
    await rm(path, { force: true });
  }
}

/** In the backup, the input of an export names the media itself, so that the restored job finds an original wherever it is by then. */
function withoutLinks(records: ServiceFiles['records'], linked: Capture['linked'], originals: LibraryMedia['originals']): Map<string, string> {
  const names = new Map<string | null, string>([...originals].map(([name, { folder }]) => [resolveMediaReference(folder, name), name]));
  return new Map([...records].map(([key, text]) => [key, !isInput(key) ? text : text.replace(LINK, (address) => {
    const file = linked.get(address);
    const name = file === undefined ? undefined : names.get(file);
    return name === undefined ? address : `/media/uploads/${encodeURIComponent(name)}`;
  })]));
}

/** Hashes only what is new or has changed since the previous backup. */
function fileStorer(repository: Repository, previous: Manifest | undefined) {
  const known = new Map<string, Omit<FileState, 'mode'>>([
    ...(previous?.files ?? []).map((file) => [recordKey(file.area, file.path), file] as const),
    ...(previous?.originals ?? []).flatMap(({ sourcePath, sizeBytes, sha256, mtimeMs }) => (
      sha256 && sizeBytes !== undefined && mtimeMs !== undefined ? [[sourcePath, { sizeBytes, sha256, mtimeMs }] as const] : []
    )),
  ]);
  /** The state of an unchanged file, as the previous backup has it. */
  const unchanged = async (key: string, source: string): Promise<FileState | undefined> => {
    const before = known.get(key);
    const now = before && await stat(source).catch(() => undefined);
    return now && now.size === before.sizeBytes && now.mtimeMs === before.mtimeMs ? { ...before, mode: now.mode & 0o777 } : undefined;
  };
  return {
    unchanged,
    /** Undefined when the file is not there any more. */
    async store(key: string, source: string): Promise<FileState | undefined> {
      const before = await unchanged(key, source);
      if (before && await repository.has(before)) return before;
      // Media that is being converted is away for a moment.
      return await repository.putFile(source) ?? await delay(200).then(() => repository.putFile(source));
    },
  };
}

const stateOf = ({ sizeBytes, sha256, mode, mtimeMs }: FileState): FileState => ({ sizeBytes, sha256, mode, mtimeMs });

/** The exports and uploads. The record of one that has gone since goes too: a listed export always has its file. */
async function storeServiceFiles(
  { store }: ReturnType<typeof fileStorer>, paths: readonly string[], records: Map<string, string>,
): Promise<BackupFile[]> {
  const files: BackupFile[] = [];
  for (const path of paths) {
    const file = await store(recordKey('library', path), join(areaFolder('library'), path));
    if (file) files.push({ area: 'library', path, ...stateOf(file) });
    else records.delete(recordKey('library', path.replace(/^((?:[^/]+\/){3}[^/.]+).*$/, '$1.json')));
  }
  return files;
}

async function describeOriginals(
  { store, unchanged }: ReturnType<typeof fileStorer>, originals: LibraryMedia['originals'], withOriginals: boolean,
): Promise<Original[]> {
  const described: Original[] = [];
  for (const [name, { folder, sourcePath, sizeBytes, sha256 }] of originals) {
    const file = resolveMediaReference(folder, name);
    const info = file ? await stat(file).catch(() => undefined) : undefined;
    const stored = withOriginals && info ? await store(sourcePath, sourcePath) : undefined;
    const recorded = { name, sourcePath, sizeBytes, sha256, isStored: stored !== undefined };
    if (stored) described.push({ ...recorded, sizeBytes: stored.sizeBytes, sha256: stored.sha256, mtimeMs: stored.mtimeMs });
    else if (!info) described.push(recorded);
    else {
      // To recognise it on another machine. Reading a large one takes long, but only the first time.
      const hash = sizeBytes === info.size && sha256 ? sha256 : (await unchanged(sourcePath, sourcePath))?.sha256 ?? await sha256File(sourcePath);
      described.push({ ...recorded, sizeBytes: info.size, sha256: hash, mtimeMs: info.mtimeMs });
    }
  }
  return described;
}

export async function createBackup({ to, withOriginals }: BackupRequest): Promise<Manifest> {
  const { rootDir } = runtimeProfile();
  assertNoUnfinishedRestore(rootDir);
  if (!existsSync(join(rootDir, DATABASE))) throw new ApiError('not_found', `There is no library in ${rootDir} yet. Start the service on it once.`);
  const folder = await realpath(to).catch(() => resolve(to));
  for (const own of [rootDir, ...uploadReadDirs()]) {
    if (isPathInside(await realpath(own).catch(() => own), folder)) {
      throw new ApiError('invalid_request', `${to} is inside the library, and would be lost with it. Choose a folder elsewhere, best on another disk.`);
    }
  }
  const repository = await openRepository(folder, { create: true });
  const release = await repository.claim();
  try {
    const [newest] = await repository.ids();
    // Only to save work, so a damaged one does not matter here.
    const previous = newest === undefined ? undefined : await repository.manifest(newest).catch(() => undefined);
    const storer = fileStorer(repository, previous);
    const createdAt = Date.now();
    const { records: captured, files: serviceFiles, database, linked } = await capture();
    const { file: databaseFile, libraryFormat, used } = await storeDatabase(repository, database).finally(() => database.close());
    const media = await libraryMedia();
    const records = withoutLinks(captured, linked, media.originals);
    const files = [databaseFile, ...await storeAccounts(repository), ...await storeServiceFiles(storer, serviceFiles, records)];
    for (const [key, text] of records) {
      const [area, path] = key.split(/:(.*)/s) as [BackupFile['area'], string];
      files.push({ area, path, ...await repository.putText(text), mode: 0o600, mtimeMs: createdAt });
    }
    for (const path of await extraFiles()) {
      const file = await storer.store(recordKey('library', path), join(folderOf(path), path));
      if (file) files.push({ area: 'library', path, ...stateOf(file) });
    }
    for (const [name, path] of media.files) {
      const file = await storer.store(recordKey('media', name), path);
      if (file) files.push({ area: 'media', path: name, ...stateOf(file) });
    }
    const originals = await describeOriginals(storer, media.originals, withOriginals);
    const present = new Set([...files.filter(({ area }) => area === 'media').map(({ path }) => path), ...originals.map(({ name }) => name)]);
    const manifest: Manifest = {
      version: 1,
      id: new Date(createdAt).toISOString().replace(/[-:.]/g, ''),
      createdAt,
      appVersion: appPackage.version,
      libraryFormat,
      mediaFolders: uploadReadDirs(),
      files,
      originals,
      missing: [...used].filter((name) => !present.has(name)).sort(),
      secrets: secretFiles().map(({ name }) => name),
    };
    await repository.addManifest(manifest);
    return manifest;
  } finally {
    release();
  }
}
