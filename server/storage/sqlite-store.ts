// SQLite-backed project-store lifecycle and primitives.
//
// Initialization imports legacy data atomically before any database access.
// SQLite is the sole persistent backend; original JSON files remain backups.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectIdFromProjectStoreKey } from '../../shared/project-store-validation.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { assertSupported, upgradeLibrary } from './library-format.ts';
import {
  RECEIPT_PHASE,
  ensureJsonImported,
  readAuthoritativeImportReceipt,
} from './sqlite-migration.ts';
import { assertNoUnfinishedRestore } from './unfinished-restore.ts';

export interface StoredEntryValue {
  found: boolean;
  value?: unknown;
}

let database: DatabaseSync | null = null;
let databaseHadKvTableAtOpen = false;
let initialization: Promise<void> | undefined;
let ready = false;

export function storePath(): string {
  const profile = runtimeProfile();
  // Keep the database outside the read-only legacy backup directory.
  return join(profile.rootDir, 'project-store-v1.sqlite3');
}

function openDatabase(): DatabaseSync {
  if (database) return database;
  assertNoUnfinishedRestore(runtimeProfile().rootDir);
  const path = storePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    assertSupported(db); // Before anything below writes to it.
    const existingKvTable = db.prepare(`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'
    `).get() as { name?: string } | undefined;
    databaseHadKvTableAtOpen = existingKvTable?.name === 'kv';
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    database = db;
    return db;
  } catch (error) {
    try { db.close(); } catch { /* preserve the initialization error */ }
    throw error;
  }
}

/** Readiness only: never opens a database or selects a different backend. */
export function sqliteStoreReady(): boolean {
  return ready;
}

/** All callers share one startup import; failure blocks every storage operation. */
export function initializeSqliteProjectStore(): Promise<void> {
  initialization ??= Promise.resolve().then(async () => {
    const db = await patiently(openDatabase);
    await patiently(() => ensureJsonImported(db, runtimeProfile(), databaseHadKvTableAtOpen));
    const receipt = readAuthoritativeImportReceipt(db);
    if (!receipt || receipt.phase !== RECEIPT_PHASE) {
      throw new Error('SQLite initialization completed without an authoritative receipt');
    }
    await upgradeLibrary(db, storePath());
    ready = true;
  }).catch((error: unknown) => {
    ready = false;
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function requireDatabase(): DatabaseSync {
  if (!ready || !database) throw new Error('SQLite project store is not initialized');
  assertSupported(database); // A newer version may have upgraded it since this one opened it.
  return database;
}

/**
 * Connections the store owns besides its main one. fulltext-search.ts and
 * semantic-vectors.ts each hold a second long-lived DatabaseSync on the same
 * file, and Windows refuses to delete a file while a handle is open: a verifier
 * that closed only the main connection still failed its temp-library cleanup
 * with EPERM after the assertions had passed. Those modules register their own
 * closer at import time (importing them from here would be a cycle).
 */
const connectionClosers = new Set<() => void>();

export function registerSqliteStoreConnectionCloser(closer: () => void): void {
  connectionClosers.add(closer);
}

/** Desktop shutdown: release search/vector handles before the main WAL connection. */
export function closeSqliteProjectStore(): void {
  ready = false;
  const errors: unknown[] = [];
  for (const close of connectionClosers) {
    try { close(); } catch (error) { errors.push(error); }
  }
  try {
    database?.close();
    database = null;
    databaseHadKvTableAtOpen = false;
  } catch (error) { errors.push(error); } // retain the handle so shutdown can retry
  initialization = undefined;
  ready = false;
  if (errors.length) throw new AggregateError(errors, 'Unable to close all SQLite project-store connections');
}

export const resetSqliteStoreForTests = closeSqliteProjectStore;

const encode = (value: unknown): string => JSON.stringify(value);
const decode = (raw: string): unknown => JSON.parse(raw);

export interface SQLiteImmediateStore {
  readEntry(key: string): StoredEntryValue;
  writeEntry(key: string, value: unknown): void;
  deleteEntry(key: string): void;
  /** Remove every key whose parsed owning project id matches exactly. */
  deleteProjectEntries(projectId: string): void;
}

function immediateStore(db: DatabaseSync): SQLiteImmediateStore {
  const read = db.prepare('SELECT v FROM kv WHERE k = ?');
  const write = db.prepare(
    'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
  );
  const remove = db.prepare('DELETE FROM kv WHERE k = ?');
  return {
    readEntry: (key) => {
      const row = read.get(key) as { v: string } | undefined;
      return row ? { found: true, value: decode(row.v) } : { found: false };
    },
    writeEntry: (key, value) => { write.run(key, encode(value)); },
    deleteEntry: (key) => { remove.run(key); },
    deleteProjectEntries: (projectId) => {
      const rows = db.prepare('SELECT k FROM kv').all() as Array<{ k: string }>;
      for (const { k } of rows) if (projectIdFromProjectStoreKey(k) === projectId) remove.run(k);
    },
  };
}

/** Undo a failed transaction. SQLite may have done so already, for example on a full disk. */
function rollback(db: DatabaseSync): void {
  try { db.exec('ROLLBACK'); } catch { /* preserve the error that ended the transaction */ }
}

/** Execute a synchronous read/validate/write state transition under SQLite's writer lock. */
export function sqliteImmediateTransaction<T>(work: (store: SQLiteImmediateStore) => T): T {
  const db = requireDatabase();
  db.exec('BEGIN IMMEDIATE');
  try {
    assertSupported(db); // Again, because that upgrade may have been what the lock waited for.
    const result = work(immediateStore(db));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollback(db);
    throw error;
  }
}

export const SQLITE_BUSY = 5;
const LOCK_ATTEMPTS = 4;

/** As sqliteImmediateTransaction, but patient while another process keeps writing. */
export const sqlitePatientTransaction = <T>(work: (store: SQLiteImmediateStore) => T): Promise<T> => (
  patiently(() => sqliteImmediateTransaction(work))
);

/**
 * SQLite waits 5 seconds for the lock and blocks this whole process meanwhile, so everything else
 * gets a moment before the next attempt.
 */
async function patiently<T>(attemptOnce: () => T): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return attemptOnce();
    } catch (error) {
      if (attempt === LOCK_ATTEMPTS || (error as { errcode?: number }).errcode !== SQLITE_BUSY) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

/** Full snapshot (equivalent of readDirectoryEntries). */
export async function sqliteReadAll(): Promise<Record<string, unknown>> {
  const rows = requireDatabase().prepare('SELECT k, v FROM kv').all() as Array<{
    k: string;
    v: string;
  }>;
  const entries: Record<string, unknown> = {};
  for (const row of rows) entries[row.k] = decode(row.v);
  return entries;
}

/** Single key read (equivalent of readEntryFile). */
export async function sqliteReadEntry(key: string): Promise<StoredEntryValue> {
  const row = requireDatabase().prepare('SELECT v FROM kv WHERE k = ?').get(key) as
    | { v: string }
    | undefined;
  return row ? { found: true, value: decode(row.v) } : { found: false };
}

/** The keys that begin with `prefix`. */
export async function sqliteReadKeys(prefix: string): Promise<string[]> {
  const rows = requireDatabase().prepare('SELECT k FROM kv WHERE substr(k, 1, ?) = ? ORDER BY k').all([...prefix].length, prefix) as Array<{ k: string }>;
  return rows.map(({ k }) => k);
}

/** Single key write (equivalent of writeStoredEntry). */
export async function sqliteWriteEntry(key: string, value: unknown): Promise<void> {
  sqliteImmediateTransaction((store) => store.writeEntry(key, value));
}

/** Full replace in one transaction (equivalent of writeEntries). */
export async function sqliteWriteAll(entries: Record<string, unknown>): Promise<void> {
  sqliteImmediateTransaction((store) => {
    for (const [key, value] of Object.entries(entries)) store.writeEntry(key, value);
  });
}

/** Single key delete (equivalent of durableRemove(entryPath)). */
export async function sqliteDeleteEntry(key: string): Promise<void> {
  sqliteImmediateTransaction((store) => store.deleteEntry(key));
}
