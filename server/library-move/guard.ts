// What every command asks before it opens the library, so that none starts an empty one in the place of one that is
// only out of reach, and none writes to one that is just being moved.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readDataDirPointerRecord } from '../data-dir.ts';
import { DATA_DIR_ENV, isIsolatedDevProfile, runtimeProfile } from '../runtime-profile.ts';
import { DATABASE } from './places.ts';
import { readMove } from './plan.ts';

export class LibraryPlaceError extends Error {
  // cli/main.ts recognises it by name.
  override readonly name = 'LibraryPlaceError';
}

export async function requireLibraryInPlace(home = homedir()): Promise<void> {
  if (process.env[DATA_DIR_ENV]?.trim() || isIsolatedDevProfile()) return;
  const move = await readMove(home);
  if (move && move.state !== 'failed') {
    throw new LibraryPlaceError('The library is being moved to another folder. Try again when the server has finished that, or start the server, which goes on with it.');
  }
  const pointer = readDataDirPointerRecord(home);
  if (!pointer?.mustExist) return;
  const { rootDir, mediaDir } = runtimeProfile();
  const missing = pointer.dataDir && !existsSync(join(rootDir, DATABASE)) ? rootDir : pointer.mediaDir && !existsSync(mediaDir) ? mediaDir : null;
  if (missing === null) return;
  throw new LibraryPlaceError(`The ${missing === rootDir ? 'library' : 'media'} of this server should be in ${missing}, but nothing is there. `
    + 'Its disk or NAS may be off or not mounted, or the folder is not approved any more (docker/folders.sh list on the machine of the server). '
    + 'Nothing was changed. The server starts by itself once the folder is back.');
}
