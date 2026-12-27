// The library format: what an upgrade leaves behind when it works, fails or meets another one, and
// that no version touches a library that a newer one has written.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.js';
import { LIBRARY_FORMAT, libraryFormatAt, LibraryFormatError, upgradeLibrary } from './library-format.ts';
import {
  closeSqliteProjectStore, initializeSqliteProjectStore, sqliteReadAll, sqliteReadEntry, sqliteWriteEntry, storePath,
} from './sqlite-store.ts';

type Migration = (db: DatabaseSync) => void;
const add = (key: string): Migration => (db) => { db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run(key, '1'); };

/** In a process of its own, with the time to overlap with another one. */
const [, , role, target] = process.argv;
if (role === 'upgrade') {
  const db = new DatabaseSync(target!);
  db.exec('PRAGMA busy_timeout = 5000');
  await upgradeLibrary(db, target!, [add('once')]);
  db.close();
  process.exit();
}
if (role === 'killed') {
  const db = new DatabaseSync(target!);
  const folder = join(dirname(target!), 'pre-upgrade');
  setInterval(() => { if (existsSync(folder) && readdirSync(folder, { recursive: true }).length > 1) process.kill(process.pid, 'SIGKILL'); }, 1);
  await upgradeLibrary(db, target!, [add('never')]);
  process.exit();
}
if (role === 'newer-version') {
  const db = new DatabaseSync(target!);
  db.exec('BEGIN IMMEDIATE; PRAGMA user_version = 77;');
  process.stdout.write('locked');
  setTimeout(() => { db.exec('COMMIT'); db.close(); }, 500);
  await new Promise((resolve) => setTimeout(resolve, 600));
  process.exit();
}

const child = (...args: string[]) => spawn(process.execPath, ['--import', 'tsx', import.meta.filename, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });

/** A library of its own, as versions without a format number left it. */
function oldLibrary(name: string): { db: DatabaseSync; path: string; rows(): string[]; copies(): string[] } {
  const path = join(TEST_ROOT, name, 'project-store-v1.sqlite3');
  mkdirSync(dirname(path));
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL); INSERT INTO kv VALUES ('old', '1');");
  return {
    db,
    path,
    rows: () => db.prepare('SELECT k FROM kv ORDER BY rowid').all().map(({ k }) => String(k)),
    copies: () => readdirSync(dirname(path), { recursive: true }).map(String).filter((name) => /^pre-upgrade\/.*(?<!-shm|-wal)$/.test(name)).sort(),
  };
}
const version = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

// If this fails, an older version cannot open what this one saves. Add a migration to library-format.ts, then change the numbers here.
assert.deepEqual({ LIBRARY_FORMAT, CURRENT_PROJECT_VERSION }, { LIBRARY_FORMAT: 1, CURRENT_PROJECT_VERSION: 3 });

// A library from before the number existed gets it, and needs no copy as nothing else changes.
{
  const { db, path, rows, copies } = oldLibrary('unnumbered');
  assert.equal(libraryFormatAt(path), 1);
  assert.equal(version(db), 0);
  await upgradeLibrary(db, path);
  assert.deepEqual([version(db), rows(), copies()], [1, ['old'], []]);
  assert.equal(libraryFormatAt(join(TEST_ROOT, 'nowhere')), null);
}

// Migrations run in order, only those that are missing, each time after a copy of what was there.
{
  const { db, path, rows, copies } = oldLibrary('ordered');
  await upgradeLibrary(db, path, [add('two')]);
  assert.deepEqual([version(db), rows()], [2, ['old', 'two']]);
  let copiedFirst = false;
  await upgradeLibrary(db, path, [add('two'), (own) => { copiedFirst = copies().length === 2; add('three')(own); }, add('four')]);
  assert.deepEqual([version(db), rows(), copiedFirst], [4, ['old', 'two', 'three', 'four'], true]);
  assert.match(copies()[1]!, /-format-2\.sqlite3$/);
  const copy = new DatabaseSync(join(dirname(path), copies()[1]!), { readOnly: true });
  assert.deepEqual([version(copy), copy.prepare('SELECT k FROM kv ORDER BY rowid').all().map(({ k }) => k)], [2, ['old', 'two']]);
  copy.close();
  const migrations = ['two', 'three', 'four'].map(add);
  await upgradeLibrary(db, path, migrations);
  assert.equal(copies().length, 2, 'nothing to do, nothing to copy');
  for (const key of ['five', 'six', 'seven']) {
    migrations.push(add(key));
    await upgradeLibrary(db, path, migrations);
  }
  assert.equal(copies().length, 3);
  assert.match(copies()[0]!, /-format-4\./, 'the oldest copies went');
  await assert.rejects(upgradeLibrary(db, path, [add('two')]), /newer version of CTD Edit Studio.*format 7.*up to 2/);
  assert.equal(version(db), 7);
}

// An upgrade that fails halfway leaves everything as it was, and so does one that cannot make its copy.
{
  const { db, path, rows, copies } = oldLibrary('failing');
  await assert.rejects(upgradeLibrary(db, path, [add('two'), () => { throw new Error('no such column'); }]), (error) => (
    error instanceof LibraryFormatError && /format 3 and is unchanged \(no such column\)/.test(error.message)
  ));
  assert.deepEqual([libraryFormatAt(path), rows(), copies().length], [1, ['old'], 1]);
  await upgradeLibrary(db, path, [add('two')]);
  assert.deepEqual(rows(), ['old', 'two'], 'the connection can still be used');

  const full = oldLibrary('full');
  writeFileSync(join(dirname(full.path), 'pre-upgrade'), 'in the way');
  await assert.rejects(upgradeLibrary(full.db, full.path, [add('two')]), LibraryFormatError);
  assert.deepEqual([libraryFormatAt(full.path), full.rows()], [1, ['old']]);
}

// One that is killed while it makes the copy leaves half of it. The next one removes that.
{
  const { db, path, rows, copies } = oldLibrary('killed');
  db.exec("INSERT INTO kv VALUES ('large', hex(zeroblob(20000000)))");
  assert.equal((await once(child('killed', path), 'exit'))[1], 'SIGKILL');
  assert.equal(libraryFormatAt(path), 1);
  assert.notDeepEqual(copies(), []);
  await upgradeLibrary(db, path, [add('two')]);
  assert.deepEqual([rows(), copies().length], [['old', 'large', 'two'], 1]);
}

// Several processes start at once: one upgrades, the others wait for it.
{
  const { path, rows, copies } = oldLibrary('together');
  const codes = await Promise.all([1, 2, 3].map(async () => (await once(child('upgrade', path), 'exit'))[0]));
  assert.deepEqual([codes, rows(), copies().length], [[0, 0, 0], ['old', 'once'], 1]);
}

// The project store numbers its database, and refuses one that is newer without writing to it.
const { id } = await createTestProject('Kept project');
const path = storePath();
{
  const db = new DatabaseSync(path, { readOnly: true });
  assert.equal(version(db), LIBRARY_FORMAT);
  db.close();
}
const NEWER = /newer version of CTD Edit Studio has upgraded this library to format 77/;
{
  // Another version upgrades it while this one is about to write, and has checked already.
  const newer = child('newer-version', path);
  await once(newer.stdout, 'data');
  const before = await sqliteReadAll();
  await assert.rejects(sqliteWriteEntry('project:late', {}), NEWER);
  await once(newer, 'exit');
  await assert.rejects(sqliteReadEntry(`project:${id}`), NEWER);
  closeSqliteProjectStore();

  // Its tables may be others.
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE kv RENAME TO documents; PRAGMA wal_checkpoint(TRUNCATE);');
  const bytes = readFileSync(path);
  await assert.rejects(initializeSqliteProjectStore(), NEWER);
  const cli = join(import.meta.dirname, '../../cli/main.ts');
  const occ = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { encoding: 'utf8' });
  const { status, stdout, stderr } = occ('project', 'list');
  assert.deepEqual([status, stdout], [1, '']);
  assert.match(stderr, /^A newer version[^\n]+77[^\n]+up to 1\.[^\n]+restore a backup[^\n]+\n$/);
  assert.match(occ('verify').stderr, NEWER);
  assert.equal(JSON.parse(occ('where', '--json').stdout).libraryFormat, 77);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert(bytes.equals(readFileSync(path)), 'the refused library was changed');

  db.exec(`ALTER TABLE documents RENAME TO kv; PRAGMA user_version = ${LIBRARY_FORMAT};`);
  db.close();
  await initializeSqliteProjectStore();
  assert.deepEqual(await sqliteReadAll(), before);
  closeSqliteProjectStore();
}

console.log('library-format.verify: ok');
