// Moves the library while no service uses it: copy, compare, write to disk, and only then change the pointer that
// every process follows. Until that moment the old library is untouched and counts, whatever goes wrong or is killed.
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, open, readdir, rename, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readDataDirPointerRecord, StorageError, writeDataDirPointer } from '../data-dir.ts';
import { isPathInside } from '../directory-watch-import.ts';
import { ApiError } from '../headless/contract.ts';
import { isFinished, jobStore } from '../headless/job-record.ts';
import { claimFile } from '../headless/service-lock.ts';
import { syncDirectory } from '../plugins/project-store-durable.ts';
import { checkSpace, type CopyEntry, databaseFingerprint, digest, entryStat, makeFolderLike } from '../storage-relocation.ts';
import { MOVED_AWAY } from '../storage/library-format.ts';
import { copyDatabase } from '../storage/sqlite-copy.ts';
import { DATABASES, filesToCopy, halves, SIDECARS, stagingFor } from './files.ts';
import { checkPlace, checkStillApproved, currentPlace, DATABASE, disksOf, isFree, LIBRARY_NAMES, ownRoot } from './places.ts';
import { type LibraryMove, MoveError, type Prepared, readMove, removeMove, writeMove } from './plan.ts';

const MAX_ATTEMPTS = 5;
type OnProgress = (doneBytes: number, totalBytes: number) => void;

/** What would be different if somebody had written to the library. */
const stateOf = async (entries: readonly CopyEntry[]) => JSON.stringify(await Promise.all(entries.map(async ({ source, database }) => {
  if (database) return [source, await databaseFingerprint(source)];
  const { size, mtimeMs } = await stat(source);
  return [source, size, mtimeMs];
})));

async function sync(path: string): Promise<void> {
  const file = await open(path, 'r');
  await file.sync().finally(() => file.close());
}

async function copyOne({ source, destination, database }: CopyEntry): Promise<void> {
  await makeFolderLike(dirname(source), dirname(destination));
  const { mode, atime, mtime } = await stat(source);
  if (database) await copyDatabase(source, destination);
  else {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    if (await digest(source) !== await digest(destination)) throw new Error(`The copy of ${source} is not like the original.`);
    // Backups recognise a file by its time. Some disks have no such thing, and no permissions either.
    await utimes(destination, atime, mtime).catch(() => undefined);
  }
  await chmod(destination, mode & 0o777).catch(() => undefined);
  await sync(destination);
}

async function syncFolders(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await syncFolders(join(folder, entry.name));
  await syncDirectory(folder);
}

/** Copies everything into folders beside its place. Nothing has its final name yet. */
async function prepare(move: LibraryMove, onProgress?: OnProgress): Promise<Prepared[]> {
  const { movesRoot, movesMedia } = halves(move);
  const staging = stagingFor(move);
  const entries = await filesToCopy(move);
  const prepared: Prepared[] = [];
  // The media first and the database last: without it, there is no library in that place.
  if (movesMedia) prepared.push({ from: staging.media, to: move.after.media });
  if (movesRoot) {
    const names = [...new Set(entries.map(({ destination }) => relative(staging.root, destination).split('/')[0]!).filter((name) => name !== '..'))];
    names.sort((a, b) => Number(a === DATABASE) - Number(b === DATABASE));
    prepared.push(...names.map((name) => ({ from: join(staging.root, name), to: join(move.after.root, name) })));
  }
  await checkSpace(entries);
  const locks: DatabaseSync[] = [];
  try {
    for (const { source } of entries.filter(({ database }) => database)) {
      const db = new DatabaseSync(source);
      locks.push(db);
      try {
        db.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE');
      } catch (error) {
        throw new MoveError('busy', `Another program uses ${source}.`, { cause: error });
      }
    }
    const before = await stateOf(entries);
    const totalBytes = entries.reduce((sum, { bytes }) => sum + bytes, 0);
    let doneBytes = 0;
    onProgress?.(doneBytes, totalBytes);
    if (movesRoot) await mkdir(staging.root, { recursive: true, mode: 0o700 });
    if (movesMedia) await mkdir(staging.media, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
      await copyOne(entry);
      onProgress?.(doneBytes += entry.bytes, totalBytes);
    }
    for (const [isNew, folder] of [[movesRoot, staging.root], [movesMedia, staging.media]] as const) if (isNew) await syncFolders(folder);
    const after = await filesToCopy(move);
    if (after.length !== entries.length || await stateOf(after) !== before) {
      throw new MoveError('changed', 'Another program wrote to the library while it was copied.');
    }
    return prepared;
  } finally {
    for (const db of locks) db.close();
  }
}

/** Can be repeated: what is not in the staging folder any more has its name already. */
async function publish(prepared: readonly Prepared[]): Promise<void> {
  for (const { from, to } of prepared) {
    if (!await entryStat(from)) {
      if (await entryStat(to)) continue;
      throw new MoveError('unreachable', `The copy is neither at ${from} nor at ${to}. Its disk may not be mounted.`);
    }
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await rename(from, to);
  }
  for (const folder of new Set(prepared.map(({ to }) => dirname(to)))) {
    await syncDirectory(folder);
    await syncDirectory(dirname(folder));
  }
}

/** Before the pointer has changed. Removes only what this move has made. */
async function undo(move: LibraryMove): Promise<void> {
  const staging = stagingFor(move);
  for (const { from, to } of move.prepared ?? []) if (!await entryStat(from)) await rm(to, { recursive: true, force: true });
  await rm(staging.root, { recursive: true, force: true });
  await rm(staging.media, { recursive: true, force: true });
  if (move.after.root !== ownRoot()) await rmdir(move.after.root).catch(() => undefined);
  else if (!await entryStat(join(ownRoot(), DATABASE))) await seal(ownRoot());
}

/** A version from before a library could move would look here, find nothing and start with an empty one. This stops it. */
async function seal(root: string): Promise<void> {
  const path = join(root, DATABASE);
  await rm(`${path}.new`, { force: true });
  const db = new DatabaseSync(`${path}.new`);
  try {
    db.exec(`PRAGMA user_version = ${MOVED_AWAY}`);
  } finally {
    db.close();
  }
  await rename(`${path}.new`, path);
  await syncDirectory(root);
}

/** Puts the old library aside, where it is out of the way of one that may come back, and whoever wants the space can delete it. */
async function putAside(move: LibraryMove): Promise<string> {
  const { before } = move;
  const { movesRoot, movesMedia } = halves(move);
  const suffix = `moved-${new Date(move.createdAt).toISOString().replace(/[-:.]/g, '').slice(0, 15)}`;
  const aside = join(before.root, suffix);
  const steps: Prepared[] = [];
  if (movesMedia) steps.push({ from: before.media, to: isPathInside(before.root, before.media) ? join(aside, relative(before.root, before.media)) : `${before.media}-${suffix}` });
  // Again after an interruption: a sealed database is not the old one.
  if (movesRoot) for (const name of [...LIBRARY_NAMES, ...DATABASES.flatMap((path) => SIDECARS.map((ending) => path + ending))]) if (!await isFree(join(before.root, name))) steps.push({ from: join(before.root, name), to: join(aside, name) });
  for (const { from, to } of steps) {
    if (!await entryStat(from)) continue;
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await rename(from, to);
  }
  if (movesMedia) await rmdir(dirname(before.media)).catch(() => undefined); // Only if nothing else is in it.
  if (movesRoot && before.root === ownRoot()) await seal(before.root);
  return steps.map(({ to }) => (isPathInside(aside, to) ? aside : to)).filter((path, index, all) => all.indexOf(path) === index).join(' and ');
}

function reasonOf(error: unknown): MoveError['reason'] {
  if (error instanceof MoveError) return error.reason;
  if ((error instanceof StorageError && error.code === 'STORAGE_RELOCATION_LOW_SPACE') || (error as NodeJS.ErrnoException).code === 'ENOSPC') return 'low-space';
  if (error instanceof ApiError) return error.code === 'conflict' ? 'busy' : 'unreachable';
  return 'failed';
}

async function refuseUnfinishedJobs(): Promise<void> {
  // They know where the media were.
  for (const projectId of await jobStore.projectIds()) {
    if ((await jobStore.list(projectId)).some((job) => !isFinished(job))) throw new MoveError('busy', 'There are jobs that have not ended.');
  }
}

/**
 * Finishes the move that somebody asked for, if there is one. This process must do nothing else, because its
 * runtime profile is that of the old library. Afterwards the pointer says where the library is, moved or not.
 */
export async function finishMove(onProgress?: OnProgress): Promise<void> {
  const home = homedir();
  let move = await readMove(home);
  if (!move || move.state === 'failed') return;
  const isDone = () => readDataDirPointerRecord(home)?.relocationId === move!.id;
  if (!isDone()) {
    const isThere = await entryStat(join(move.before.root, DATABASE));
    // Outside of the try: whoever has the library may be another start with this very move, and undo() would delete its copy.
    const release = isThere ? claimFile(join(move.before.root, 'headless', 'service.lock'), 'Another service uses this library.') : () => {};
    try {
      if (!isThere) throw new MoveError('unreachable', `${move.before.root} has no library. Its disk may not be mounted.`);
      if (move.attempts >= MAX_ATTEMPTS) throw new MoveError('failed', `The move was interrupted ${MAX_ATTEMPTS} times.`);
      move = { ...move, attempts: move.attempts + 1 };
      await writeMove(move, home);
      const now = currentPlace();
      if (now.root !== move.before.root || now.media !== move.before.media) throw new MoveError('changed', 'The server keeps its files somewhere else by now.');
      await checkStillApproved(move.after);
      if (move.disks && JSON.stringify(await disksOf(move.after)) !== JSON.stringify(move.disks)) {
        throw new MoveError('unreachable', `The disk of ${move.after.root} or of ${move.after.media} is not mounted.`);
      }
      if (move.state === 'queued') {
        await undo(move); // What a killed attempt left.
        await checkPlace(move.before, move.after);
        await refuseUnfinishedJobs();
        console.error(`[move] copying the library from ${move.before.root} to ${move.after.root}, with the media in ${move.after.media}`);
        const prepared = await prepare(move, onProgress);
        move = { ...move, state: 'publishing', prepared };
        await writeMove(move, home);
      }
      await publish(move.prepared!);
      const { after } = move;
      const isOwn = after.root === ownRoot();
      const mediaDir = isPathInside(after.root, after.media) ? undefined : after.media;
      await writeDataDirPointer(isOwn ? null : after.root, home, move.id, { ...(mediaDir ? { mediaDir } : {}), ...(!isOwn || mediaDir ? { mustExist: true } : {}) });
      await syncDirectory(join(home, '.openchatcut'));
    } catch (error) {
      if (!isDone()) {
        console.error('[move] the library stays where it was:', error);
        await undo(move).catch((problem: unknown) => console.error('[move] could not remove the unfinished copy:', problem));
        await writeMove({ ...move, state: 'failed', prepared: undefined, error: reasonOf(error) }, home);
        return;
      }
    } finally {
      release();
    }
  }
  try {
    for (const folder of Object.values(stagingFor(move))) await rm(folder, { recursive: true, force: true });
    console.error(`[move] the library is in ${move.after.root} now. The old one is kept in ${await putAside(move)}. Delete that when you do not need it.`);
  } catch (error) {
    console.error('[move] the library has moved, but the old one could not be put aside:', error);
  }
  await removeMove(home);
}
