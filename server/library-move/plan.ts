// The note about a move of the library that an administrator asked for in Settings. The service leaves it and stops,
// and the next start carries it out before anything opens the library. It lies in the home folder, which never moves.
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { SERVER_STORAGE_ERRORS, type ServerStorageError } from '../../shared/hosted-editor.ts';
import { atomicWriteFile, syncDirectory } from '../plugins/project-store-durable.ts';

export interface LibraryPlace {
  readonly root: string;
  readonly media: string;
}

/** A file or folder that is ready beside its place. */
export interface Prepared {
  readonly from: string;
  readonly to: string;
}

export interface LibraryMove {
  readonly version: 1;
  readonly id: string;
  readonly createdAt: number;
  /** publishing: everything is copied and checked, and only has to get its names. Until the pointer changes, the old library counts. */
  readonly state: 'queued' | 'publishing' | 'failed';
  readonly attempts: number;
  readonly before: LibraryPlace;
  readonly after: LibraryPlace;
  /** Where the disks of `after` were mounted when somebody chose it. Without one, an empty folder is in its place. */
  readonly disks?: LibraryPlace;
  readonly prepared?: readonly Prepared[];
  readonly error?: ServerStorageError;
}

/** Why the files stay where they are. The page has its own words for `reason`, and the log has `message`. */
export class MoveError extends Error {
  readonly reason: ServerStorageError;
  constructor(reason: ServerStorageError, message: string, options?: ErrorOptions) {
    super(message, options);
    this.reason = reason;
  }
}

/** cli/main.ts has this name too, because it must not load anything of the server. */
export const movePath = (home = homedir()) => join(home, '.openchatcut', 'pending-move.json');

const isPlace = (value: LibraryPlace | undefined) => [value?.root, value?.media].every((path) => typeof path === 'string' && isAbsolute(path));

export async function readMove(home = homedir()): Promise<LibraryMove | null> {
  const text = await readFile(movePath(home), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (text === undefined) return null;
  const move = JSON.parse(text) as LibraryMove;
  if (move?.version !== 1 || !/^[\da-f-]{36}$/.test(move.id) || !['queued', 'publishing', 'failed'].includes(move.state)
    || !isPlace(move.before) || !isPlace(move.after)
    || (move.error !== undefined && !SERVER_STORAGE_ERRORS.includes(move.error))) {
    throw new Error(`${movePath(home)} is damaged. The library is where data-dir.json beside it says. Delete the damaged file to go on without the move.`);
  }
  return move;
}

export async function writeMove(move: LibraryMove, home = homedir()): Promise<void> {
  await mkdir(dirname(movePath(home)), { recursive: true }); // The library itself may be elsewhere.
  await atomicWriteFile(movePath(home), `${JSON.stringify(move, null, 2)}\n`);
}

export async function removeMove(home = homedir()): Promise<void> {
  const folder = dirname(movePath(home));
  await rm(movePath(home), { force: true });
  // The halves of this and of the pointer that a killed attempt was writing.
  for (const name of await readdir(folder)) if (/^(?:pending-move|data-dir)\.json\..+\.tmp$/.test(name)) await rm(join(folder, name), { force: true });
  await syncDirectory(folder);
}
