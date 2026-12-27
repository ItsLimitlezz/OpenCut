// What belongs to a library, and where. A backup reads these places and a restore writes to them.
//
// Left out on purpose:
// - Secrets: provider keys, the operator's token and the sign-in of xAI. See SECRETS.
// - The folders of job attempts. A job starts again from its frozen input.
// - run-recovery-v1.sqlite3, the unfinished turns of the built-in agent, in the editor and in the service.
//   Without it they show as interrupted; with it, they would send their paid requests again.
// - yt-dlp in the folder "tools", which is downloaded again when it is needed.
// - Files that were being written, and the previews of media, which are made again.
// - Which media the R2 bucket has. A file that a restore brings back may be deleted there, so all are copied again.
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { readDataDirPointerRecord } from '../data-dir.ts';
import { entriesOf } from '../headless/records.ts';
import { ownRoot } from '../library-move/places.ts';
import { mcpTokenPath } from '../mcp-token.ts';
import { isSafeUploadName, uploadDir, uploadReadDirs } from '../media-dir.ts';
import { mediaReferenceNames, type RecordedMediaSource, recordedMediaSource } from '../media-references.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import type { Area } from './manifest.ts';

export { DATABASE, RUN_RECOVERY } from '../library-move/places.ts';
/** The people of the web editor. It is beside the machine keys, wherever they are. */
export const ACCOUNTS = 'accounts.sqlite';
/** What was published where, so that nothing is published twice. */
export const PUBLISHED = 'upload-post-publishes.json';
/** Folders and files of the library that a backup has besides the database and `headless`. */
export const EXTRAS = [PUBLISHED, 'plugins', 'skills'];

/** Where the plugins and skills are. They stay on the disk of the server when Settings moves its library. */
export function sharedFolder(): string {
  const { rootDir } = runtimeProfile();
  const pointer = readDataDirPointerRecord();
  return pointer?.mustExist && pointer.dataDir === rootDir ? ownRoot() : rootDir;
}
/** The folder that a file of the area "library" is in. */
export const folderOf = (path: string): string => (/^(?:plugins|skills)(?:\/|$)/.test(path) ? sharedFolder() : areaFolder('library'));

export function areaFolder(area: Area): string {
  const { rootDir, authDir } = runtimeProfile();
  return { library: rootDir, keys: join(authDir, 'machines'), media: uploadDir() }[area];
}

export function secretFiles(): Array<{ readonly name: string; readonly path: string }> {
  const { rootDir, keystorePath, mode, id } = runtimeProfile();
  const providerKeys = process.env.OPENCHATCUT_PROVIDER_KEYS_FILE;
  return [
    ...(providerKeys ? [{ name: 'the file that OPENCHATCUT_PROVIDER_KEYS_FILE names (keys of the providers)', path: providerKeys }] : []),
    { name: 'settings (keys of the providers)', path: keystorePath },
    { name: 'mcp-token (the operator\'s token)', path: mcpTokenPath(mode === 'isolated-dev' ? { profileId: id } : {}) },
    { name: 'xai-oauth-session.json (the sign-in of xAI)', path: join(rootDir, 'xai-oauth-session.json') },
  ].filter(({ path }) => existsSync(path));
}

/** Every file below `folder`, as paths within `root` with / between folders. `isLeftOut` also decides about folders. */
async function filesBelow(root: string, folder: string, isLeftOut: (path: string) => boolean): Promise<string[]> {
  const entries = await readdir(join(root, folder), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const found = await Promise.all(entries.map(async (entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.name.endsWith('.tmp') || isLeftOut(path)) return [];
    if (entry.isDirectory()) return filesBelow(root, path, isLeftOut);
    return entry.isFile() ? [path] : [];
  }));
  return found.flat();
}

/** The lock and the logs of the service, what the bucket has, and the folders of jobs beside their inputs. */
const LEFT_OUT = /^headless\/(?:service\.lock[^/]*|logs|cloud-media\.json|job-inputs\/[^/]+\/[^/]+(?<!\.json))$/;
const RECORD = /^headless\/[^/]+\/[^/]+\/[^/]+\.json$/;

export interface ServiceFiles {
  /** Small, and replaced as a whole when they change: records of the service and machine keys. By area and path. */
  readonly records: ReadonlyMap<string, string>;
  /** Exports and uploads, which belong to a record. Their paths in the library. */
  readonly files: readonly string[];
}

export const recordKey = (area: Area, path: string) => `${area}:${path}`;

export async function readServiceFiles(): Promise<ServiceFiles> {
  const records = new Map<string, string>();
  const read = async (area: Area, path: string) => {
    // Gone if the service has just removed it.
    const text = await readFile(join(areaFolder(area), path), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (text !== undefined) records.set(recordKey(area, path), text);
  };
  const paths = await filesBelow(areaFolder('library'), 'headless', (path) => LEFT_OUT.test(path));
  for (const path of paths) if (RECORD.test(path)) await read('library', path);
  for (const name of await entriesOf(areaFolder('keys'))) if (name.endsWith('.json')) await read('keys', name);
  return { records, files: paths.filter((path) => !RECORD.test(path)) };
}

export async function extraFiles(): Promise<string[]> {
  const found = await Promise.all(EXTRAS.map(async (name) => (
    await stat(join(folderOf(name), name)).then((info) => info.isFile(), () => false) ? [name] : filesBelow(folderOf(name), name, () => false)
  )));
  return found.flat();
}

export interface LibraryMedia {
  /** Files in the media folders, by name. */
  readonly files: ReadonlyMap<string, string>;
  /** Files that stayed where they were imported from. */
  readonly originals: ReadonlyMap<string, RecordedMediaSource & { readonly folder: string }>;
}

/** False also when another file has the path of the original by now, such as one from the same camera. */
export async function isInPlace({ sourcePath, sizeBytes }: RecordedMediaSource): Promise<boolean> {
  const info = await stat(sourcePath).catch(() => undefined);
  return info !== undefined && info.isFile() && (sizeBytes === undefined || info.size === sizeBytes);
}

/** The same choice as resolveUploadFile(): the first folder wins, and in it the file before the reference. */
export async function libraryMedia(): Promise<LibraryMedia> {
  const files = new Map<string, string>();
  const originals = new Map<string, RecordedMediaSource & { readonly folder: string }>();
  for (const folder of uploadReadDirs()) {
    const isNew = (name: string) => isSafeUploadName(name) && !files.has(name) && !originals.has(name);
    const [names, references] = await Promise.all([entriesOf(folder), mediaReferenceNames(folder)]);
    for (const name of names.filter(isNew)) {
      if ((await stat(join(folder, name)).catch(() => undefined))?.isFile()) files.set(name, join(folder, name));
    }
    for (const name of references.filter(isNew)) {
      const source = recordedMediaSource(folder, name);
      if (source) originals.set(name, { ...source, folder });
    }
  }
  return { files, originals };
}
