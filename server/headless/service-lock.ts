import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runtimeProfile } from '../runtime-profile.ts';
import { SQLITE_BUSY } from '../storage/sqlite-store.ts';
import { ApiError } from './contract.ts';

/** A database that gets garbage-collected closes, and that would end its claim. */
const held = new Set<DatabaseSync>();

/**
 * Make this process the only service of the library, until the returned function is called.
 * A lock on a database, because the operating system drops it however the process ends.
 */
export function claimLibrary(): () => void {
  const folder = join(runtimeProfile().rootDir, 'headless');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const claim = new DatabaseSync(join(folder, 'service.lock'));
  try {
    claim.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    claim.close();
    if ((error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
    throw new ApiError('conflict', 'Another OpenChatCut service already uses this library. Stop it first.');
  }
  held.add(claim);
  return () => {
    held.delete(claim);
    claim.close();
  };
}
