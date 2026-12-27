// Where a server may keep its library: on its own disk, or in a folder that its operator approved for writing.
import { lstat, mkdir, readdir, readFile, rename, rm, stat, statfs, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ApprovedPath, ServerStorageChange } from '../../shared/hosted-editor.ts';
import { readDataDirPointerRecord } from '../data-dir.ts';
import { isPathInside } from '../directory-watch-import.ts';
import { ApiError } from '../headless/contract.ts';
import { getKey } from '../keystore.ts';
import { configuredRoots } from '../local-path-import.ts';
import { uploadDir } from '../media-dir.ts';
import { ENTRIES } from '../storage-relocation.ts';
import { DATA_DIR_ENV, DEFAULT_DATA_DIR_ENV, isIsolatedDevProfile, runtimeProfile } from '../runtime-profile.ts';
import { libraryFormatAt, MOVED_AWAY } from '../storage/library-format.ts';
import { resolveApproved } from '../web/folders.ts';
import { type LibraryPlace, MoveError } from './plan.ts';

export const DATABASE = 'project-store-v1.sqlite3';
export const RUN_RECOVERY = 'run-recovery-v1.sqlite3';
/** In the folder of the library, besides the media. */
export const LIBRARY_NAMES = [...ENTRIES, RUN_RECOVERY];
/** What the server makes in the folder that somebody chose. */
const FOLDER = { projects: 'CTD Edit Studio', media: 'CTD Edit Studio media' } as const;
type Kind = keyof typeof FOLDER;

/**
 * What statfs() says for file systems of another machine, and for those that a program provides (FUSE), such as sshfs.
 * SQLite needs locks and shared memory that these do not have, or only seem to have, and that destroys a database.
 */
const NETWORK_DISKS: ReadonlySet<number> = new Set([
  0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x65735546, 0x01021997, // NFS, SMB in three versions, FUSE, 9P
  0x5346414f, 0x73757245, 0x00c36400, 0x0bd00bd0, 0x01161970, 0x7461636f, // AFS, Coda, Ceph, Lustre, GFS2, OCFS2
  0x786f4256, 0xbacbacbc, // the shared folders of VirtualBox and VMware
]);
export const isNetworkDisk = (type: number) => NETWORK_DISKS.has(type >>> 0);

/** Where the disk of each folder is mounted, or '' on a system that does not say it. */
export async function disksOf({ root, media }: LibraryPlace): Promise<LibraryPlace> {
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8').catch(() => '')).split('\n').flatMap((line) => line.split(' ')[4] ?? [])
    .map((path) => path.replace(/\\(\d{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))));
  const diskOf = (path: string) => mounts.filter((mount) => isPathInside(mount, path)).reduce((a, b) => (b.length > a.length ? b : a), '');
  return { root: diskOf(root), media: diskOf(media) };
}

/** The folder of a server that has moved nothing. */
export const ownRoot = () => process.env[DEFAULT_DATA_DIR_ENV]?.trim() || join(homedir(), '.openchatcut');

/** Whether the configuration names the folders. What an operator wrote there counts more than a button. */
export function isFixed(): boolean {
  const { env } = process;
  return isIsolatedDevProfile() || !env[DEFAULT_DATA_DIR_ENV]?.trim()
    || [env[DATA_DIR_ENV], env.OPENCHATCUT_PROJECT_STORE_AUTH_DIR, env.OPENCHATCUT_GENERATION_JOB_STORE, env.OPENCHATCUT_RUN_RECOVERY_DB, getKey('MEDIA_DIR')]
      .some((value) => value?.trim());
}

export const currentPlace = (): LibraryPlace => ({ root: runtimeProfile().rootDir, media: uploadDir() });

/** The approved folder that somebody chose for this one. Null if it is not in any. */
function chosenFor(path: string, kind: Kind): ApprovedPath | null {
  const [folder, ...parts] = relative(process.env.OPENCHATCUT_FOLDERS_DIR || sep, path).split(sep);
  return process.env.OPENCHATCUT_FOLDERS_DIR && isPathInside(process.env.OPENCHATCUT_FOLDERS_DIR, path) && parts.at(-1) === FOLDER[kind]
    ? { folder: folder!, path: parts.slice(0, -1).join('/') } : null;
}

export function currentChoice(): ServerStorageChange {
  const pointer = readDataDirPointerRecord();
  return {
    projects: chosenFor(runtimeProfile().rootDir, 'projects'),
    media: pointer?.mediaDir ? chosenFor(uploadDir(), 'media') : null,
  };
}

async function placeFor(choice: ApprovedPath, kind: Kind): Promise<string> {
  const parent = await resolveApproved(choice.folder, choice.path, { write: true });
  if (!await stat(parent).then((info) => info.isDirectory(), () => false)) {
    throw new ApiError('not_found', `This folder is not in "${choice.folder}" any more.`);
  }
  return join(parent, FOLDER[kind]);
}

/** Where the files would be. Throws an ApiError if the folder is not approved for writing, or its disk is away. */
export async function placeOfChoice({ projects, media }: ServerStorageChange): Promise<LibraryPlace> {
  const root = projects ? await placeFor(projects, 'projects') : ownRoot();
  return { root, media: media ? await placeFor(media, 'media') : join(root, 'media', 'uploads') };
}

/** Again right before anything is written: meanwhile a disk may have gone, or an approval. */
export async function checkStillApproved({ root, media }: LibraryPlace): Promise<void> {
  for (const [path, kind] of [[root, 'projects'], [media, 'media']] as const) {
    if (path === ownRoot() || (kind === 'media' && isPathInside(root, media))) continue;
    const choice = chosenFor(path, kind);
    if (!choice || await placeFor(choice, kind) !== path) throw new MoveError('unreachable', `${path} is not in an approved folder any more.`);
  }
}

/** Whether nothing is there. The library in that place may have been moved away before, which leaves a sealed database. */
export async function isFree(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) return true;
  if (info.isDirectory()) return (await readdir(path)).length === 0;
  return path.endsWith(DATABASE) && info.isFile() && libraryFormatAt(path) === MOVED_AWAY;
}

/** Tries out what the service will do there. */
async function tryOut(parent: string, kind: Kind): Promise<void> {
  const folder = join(parent, '.occ-probe'); // Always this name, so that the next attempt removes what a killed one left.
  try {
    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { mode: 0o700 });
    if (kind === 'projects') {
      const db = new DatabaseSync(join(folder, 'probe'));
      try {
        const mode = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode: string };
        db.exec('CREATE TABLE t (v); BEGIN IMMEDIATE; INSERT INTO t VALUES (1); COMMIT');
        if (mode.journal_mode !== 'wal') throw new Error('no WAL');
      } finally {
        db.close();
      }
      return;
    }
    await writeFile(join(folder, 'a'), 'probe', { flush: true });
    await rename(join(folder, 'a'), join(folder, 'b'));
    await symlink('b', join(folder, 'link')); // An export links to media that stayed where it was.
  } catch (error) {
    throw new MoveError(kind === 'projects' ? 'network-disk' : 'no-links', `The disk of ${parent} cannot hold ${kind}: ${(error as Error).message}`, { cause: error });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Throws if the files cannot go from one place to the other. `typeOf` is for verifies, which have no NAS. */
export async function checkPlace(before: LibraryPlace, after: LibraryPlace, typeOf = async (path: string) => (await statfs(path)).type): Promise<void> {
  const parent = (path: string) => join(path, '..');
  const roots = configuredRoots();
  const moved = ([['projects', before.root, after.root], ['media', before.media, after.media]] as const).filter(([, from, to]) => from !== to);
  for (const [kind, , to] of moved) {
    const beside = kind === 'media' && isPathInside(after.root, to);
    // Neither in one of these nor around it.
    const others = [
      ...(beside && before.root === after.root ? [] : [before.root]), before.media,
      ...(kind === 'media' && !beside ? [after.root] : []),
      ...(kind === 'projects' && !isPathInside(to, after.media) ? [after.media] : []),
    ];
    if (others.some((other) => other !== to && (isPathInside(other, to) || isPathInside(to, other)))) {
      throw new MoveError('occupied', `${to} and the folders that the server uses are in each other.`);
    }
    if (roots.some((root) => isPathInside(root, to) || isPathInside(to, root))) {
      throw new MoveError('import-folder', `Everybody with a key may import from ${to}, because of AGENT_IMPORT_ROOTS.`);
    }
    for (const path of kind === 'media' ? [to] : LIBRARY_NAMES.map((name) => join(to, name))) {
      if (!await isFree(path)) throw new MoveError('occupied', `There is something at ${path} already.`);
    }
    if (beside || to === ownRoot()) continue; // Of the disk that is tried out for the projects, or that has always been good enough.
    if (kind === 'projects' && isNetworkDisk(await typeOf(parent(to)))) {
      throw new MoveError('network-disk', `${to} is on another machine, where the database could be damaged.`);
    }
    if (!await lstat(to).then((info) => info.isDirectory(), () => true)) throw new MoveError('occupied', `${to} is not a folder.`);
    await tryOut(parent(to), kind);
  }
}
