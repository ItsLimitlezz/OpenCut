// Copies a SQLite database that other processes may be writing to, and checks the copy.
import { backup, DatabaseSync } from 'node:sqlite';

/** What the database holds at this moment, whatever others write while this is open. Close it soon: until then its WAL grows. */
export function pinDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_schema').get(); // The transaction only starts with the first read.
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** `source` is a path or a pinned database. Without a pinned one, a busy writer could make the copy start over forever. */
export async function copyDatabase(source: string | DatabaseSync, destination: string): Promise<void> {
  const db = typeof source === 'string' ? pinDatabase(source) : source;
  try {
    await backup(db, destination);
  } finally {
    if (db !== source) db.close();
  }
  await checkDatabase(destination);
}

/** Throws when the database is damaged. Only for a copy that nobody uses yet, because the check of its search index writes to it. */
export async function checkDatabase(path: string): Promise<void> {
  const copy = new DatabaseSync(path, { allowExtension: true });
  try {
    const tables = copy.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND sql IS NOT NULL").all() as Array<{ name: string; sql: string }>;
    const vectors = tables.filter(table => /\busing\s+vec0\s*\(/i.test(table.sql));
    if (vectors.length) {
      const { getLoadablePath } = await import('sqlite-vec');
      copy.loadExtension(getLoadablePath().replace(/app\.asar([\\/])/, 'app.asar.unpacked$1'));
    }
    const rows = copy.prepare('PRAGMA integrity_check').all();
    if (rows.length !== 1 || Object.values(rows[0]!)[0] !== 'ok') throw new Error('The copy of the database is damaged.');
    for (const table of vectors) copy.prepare(`SELECT count(*) FROM "${table.name.replaceAll('"', '""')}"`).get();
    // FTS5 integrity-check is a special INSERT command on the disposable copy.
    for (const table of tables.filter(table => /\busing\s+fts5\s*\(/i.test(table.sql))) {
      const name = `"${table.name.replaceAll('"', '""')}"`;
      copy.exec(`INSERT INTO ${name}(${name}, rank) VALUES ('integrity-check', 1)`);
    }
  } finally {
    copy.close();
  }
}
