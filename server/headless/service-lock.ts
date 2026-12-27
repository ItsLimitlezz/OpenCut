import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runtimeProfile } from '../runtime-profile.ts';
import { SQLITE_BUSY } from '../storage/sqlite-store.ts';
import { ApiError } from './contract.ts';

/** A database that gets garbage-collected closes, and that would end its claim. */
const held = new Set<DatabaseSync>();

/**
 * Hold the lock file at `path` until the returned function is called. Throws a conflict that says `taken`
 * while another process has it. A lock on a database, because the operating system drops it however the process ends.
 */
export function claimFile(path: string, taken: string): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const claim = new DatabaseSync(path);
  try {
    claim.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    claim.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new ApiError('conflict', taken);
  }
  held.add(claim);
  return () => {
    held.delete(claim);
    claim.close();
  };
}

/** Make this process the only service of the library, until the returned function is called. */
export function claimLibrary(): () => void {
  return claimFile(
    join(runtimeProfile().rootDir, 'headless', 'service.lock'),
    'Another CTD Edit Studio service already uses this library. Stop it first.',
  );
}
