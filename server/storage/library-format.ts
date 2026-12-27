// The number in the project database that says how the library is written. It is what keeps an
// older version from working on a library that it would misread: after a rollback, for example,
// projects with a newer document version look as if they did not exist.
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { syncDirectory } from '../plugins/project-store-durable.ts';

type Migration = (db: DatabaseSync) => void;

/**
 * Entry n takes a library from format n + 1 to n + 2. Add one, and never change or remove one,
 * whenever the version before could not read what this one writes: a table, the version of the
 * project documents or the files under headless/.
 */
const MIGRATIONS: readonly Migration[] = [];

/** What this version reads and writes. */
export const LIBRARY_FORMAT = MIGRATIONS.length + 1;

/**
 * The number in the empty database that stays where a library was before Settings moved it. Every version
 * refuses it, also one from before that could be done, which would otherwise start an empty library there.
 */
export const MOVED_AWAY = 2 ** 31 - 1;

const KEEP_COPIES = 3;

/** A problem with the library as a whole. The message is for the person who runs OpenChatCut. */
export class LibraryFormatError extends Error {
  // cli/main.ts recognises it by name.
  override readonly name = 'LibraryFormatError';
}

const storedFormat = (db: DatabaseSync): number => (
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
);

/** Libraries from before the number existed have 0 and are written like format 1. */
export const libraryFormatOf = (db: DatabaseSync): number => storedFormat(db) || 1;

/** The format of the library in this database file, or null if there is no such file. Changes nothing. */
export function libraryFormatAt(path: string): number | null {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return libraryFormatOf(db);
  } finally {
    db.close();
  }
}

/** Throws if a newer version has written the library. */
export function assertSupported(db: DatabaseSync, supported = LIBRARY_FORMAT): void {
  const format = libraryFormatOf(db);
  if (format <= supported) return;
  if (format === MOVED_AWAY) {
    throw new LibraryFormatError('The library that was in this folder has been moved to another one in the settings of the web editor. '
      + 'OPENCHATCUT_DATA_DIR and --data-dir must not name the old folder.');
  }
  throw new LibraryFormatError(
    `A newer version of CTD Edit Studio has upgraded this library to format ${format}, and this version only knows up to ${supported}. `
    + 'Nothing was changed. Use the newer version, or restore a backup from before its upgrade.',
  );
}

/** Copy the database while its caller keeps everybody from writing to it. Otherwise the copy could start over forever. */
async function copyBeforeUpgrade(path: string, format: number): Promise<void> {
  const folder = join(dirname(path), 'pre-upgrade');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const copy = join(folder, `${new Date().toISOString().replaceAll(':', '-')}-format-${format}.sqlite3`);
  // A folder, because SQLite puts a journal beside the copy.
  const unfinished = join(folder, 'unfinished');
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    await rm(unfinished, { recursive: true, force: true }); // Of an upgrade that was killed.
    await mkdir(unfinished, { mode: 0o700 });
    await backup(source, join(unfinished, 'copy'));
    await rename(join(unfinished, 'copy'), copy);
    await syncDirectory(folder);
  } finally {
    source.close();
    await rm(unfinished, { recursive: true, force: true });
  }
  // The names begin with the time.
  const copies = (await readdir(folder)).filter((name) => name.endsWith('.sqlite3')).sort();
  for (const name of copies.slice(0, -KEEP_COPIES)) await rm(join(folder, name), { force: true });
}

/**
 * Bring the library in `db`, the database at `path`, to the current format. All migrations it needs
 * run in one transaction, so it ends up either upgraded or exactly as it was. `migrations` is for verifies.
 */
export async function upgradeLibrary(db: DatabaseSync, path: string, migrations = MIGRATIONS): Promise<void> {
  const target = migrations.length + 1;
  if (storedFormat(db) === target) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Only now: another process may have upgraded it while this one waited for the lock.
    assertSupported(db, target);
    const format = libraryFormatOf(db);
    if (format < target) await copyBeforeUpgrade(path, format);
    for (const migrate of migrations.slice(format - 1)) migrate(db);
    db.exec(`PRAGMA user_version = ${target}; COMMIT;`);
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite has already done so */ }
    if (error instanceof LibraryFormatError) throw error;
    throw new LibraryFormatError(
      `The library could not be upgraded to format ${target} and is unchanged (${(error as Error).message}). `
      + 'Check the free space and that no other CTD Edit Studio uses it, then start again. Until then, the version before still works with it.',
      { cause: error },
    );
  }
}
