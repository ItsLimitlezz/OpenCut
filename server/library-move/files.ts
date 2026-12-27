// Which files belong to the library, and where they go while they are not all there yet.
import { dirname, join } from 'node:path';
import { isPathInside } from '../directory-watch-import.ts';
import { type CopyEntry, entryStat, filesIn } from '../storage-relocation.ts';
import { DATABASE, LIBRARY_NAMES, RUN_RECOVERY } from './places.ts';
import { type LibraryMove, MoveError } from './plan.ts';

type Way = Pick<LibraryMove, 'id' | 'before' | 'after'>;

export const DATABASES = [DATABASE, RUN_RECOVERY, 'project-store-auth-v1/accounts.sqlite'];
export const SIDECARS = ['-wal', '-shm', '-journal'];

/** What moves: the folder of the library, the media, or both. */
export const halves = ({ before, after }: Way) => ({ movesRoot: before.root !== after.root, movesMedia: before.media !== after.media });
export const stagingFor = ({ id, after }: Way) => ({ root: join(after.root, `.moving-${id}`), media: join(dirname(after.media), `.moving-${id}-media`) });

/** What has to be copied, and to where first. */
export async function filesToCopy(way: Way): Promise<CopyEntry[]> {
  const { before } = way;
  const { movesRoot, movesMedia } = halves(way);
  const staging = stagingFor(way);
  const databases = new Set(DATABASES.map((name) => join(before.root, name)));
  // The lock of the service is held meanwhile. SQLite loses its locks when somebody else in this process closes the file.
  const leftOut = new Set([join(before.media, 'export-references'), join(before.root, 'headless/service.lock'),
    ...[...databases, join(before.root, 'headless/service.lock')].flatMap((path) => SIDECARS.map((suffix) => path + suffix))]);
  const walk = { isDatabase: (path: string) => databases.has(path), isLeftOut: (path: string) => leftOut.has(path) };
  const entries: CopyEntry[] = [];
  if (movesRoot) for (const name of LIBRARY_NAMES) {
    if (await entryStat(join(before.root, name))) await filesIn(join(before.root, name), join(staging.root, name), entries, walk);
  }
  if (movesMedia && await entryStat(before.media)) await filesIn(before.media, staging.media, entries, walk);
  // A new library has no media yet, but a folder of their own was there once.
  else if (movesMedia && !isPathInside(before.root, before.media)) throw new MoveError('unreachable', `The media should be in ${before.media}, but nothing is there. Its disk may not be mounted.`);
  return entries;
}
