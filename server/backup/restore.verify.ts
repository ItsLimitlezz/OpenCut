// A restore into an empty and into a used library, killed at every step, and what it makes of keys and unfinished jobs.
import { createTestProject, TEST_ROOT, writeWav } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs, { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { storeArtifact } from '../headless/artifacts.ts';
import { attemptFolder, inputStore, type Job, jobStore } from '../headless/job-record.ts';
import { issueMachineKey, revokeMachineKey } from '../headless/machine-keys.ts';
import { uploadDir } from '../media-dir.ts';
import { registerMediaReference } from '../media-references.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { LIBRARY_FORMAT } from '../storage/library-format.ts';
import { closeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { restoreJournal } from '../storage/unfinished-restore.ts';
import { createBackup } from './create.ts';
import { openRepository } from './repository.ts';
import { restoreBackup } from './restore.ts';
import { occ, type Occ } from './test-occ.ts';

const { rootDir } = runtimeProfile();
const backups = join(TEST_ROOT, 'backups');
const KILL = import.meta.resolve('./test-kill.mjs');

const { id: projectId, revision } = await createTestProject();
mkdirSync(uploadDir(), { recursive: true });
const original = join(TEST_ROOT, 'footage', 'take.wav');
mkdirSync(dirname(original));
writeWav(original, 0.5, 2);
writeWav(join(uploadDir(), 'inside.wav'));
await registerMediaReference(uploadDir(), 'outside.wav', original);

const job = (changes: Partial<Job>): Job => ({
  id: randomUUID(), projectId, kind: 'export', status: 'running', revision, createdAt: 1, startedAt: 2, createdBy: { id: 'operator', name: 'operator' },
  progress: 0.5, phase: 'render', attempt: 1, interruptions: 1, request: { projectId }, tempDir: join(TEST_ROOT, 'occ-job-running'), ...changes,
});
const running = job({});
const paying = job({ status: 'running', paid: { provider: 'fake', state: 'submitting' } });
const done = job({ status: 'completed', finishedAt: 3 });
for (const one of [running, paying, done]) await jobStore.write(one);
const elsewhere = join(TEST_ROOT, 'elsewhere.wav');
await inputStore.write({
  id: running.id, projectId, createdAt: 1, input: { file: join(uploadDir(), 'inside.wav'), similar: `${uploadDir()}-old/x.wav` },
  leftovers: [join(uploadDir(), 'export-references', 'x'), elsewhere],
});
mkdirSync(attemptFolder(running), { recursive: true });
const sourcePath = join(TEST_ROOT, 'cut.wav');
writeWav(sourcePath);
const artifact = await storeArtifact({ projectId, jobId: done.id, revision, sourcePath, name: 'cut.wav', media: { mime: 'audio/wav', ext: 'wav' } });
const [laptop, phone] = [await issueMachineKey({ name: 'laptop', scopes: ['read'] }), await issueMachineKey({ name: 'phone', scopes: ['read'] })];
await revokeMachineKey(phone.key.id);
writeFileSync(join(rootDir, 'upload-post-publishes.json'), '{"a":"backup","b":"backup"}');
writeFileSync(runtimeProfile().keystorePath, 'OPENAI_API_KEY=x');
mkdirSync(join(rootDir, 'skills'));
writeFileSync(join(rootDir, 'skills', 'cut.md'), 'skill');
// Damaged records, which the service leaves out. They must not make the backup useless.
const damaged = {
  [`headless/jobs/${projectId}/${randomUUID()}.json`]: '{"status":"queued",',
  [`headless/job-inputs/${projectId}/${randomUUID()}.json`]: '{"input":{}}',
  [`project-store-auth-v1/machines/${randomUUID()}.json`]: 'null',
};
for (const [path, text] of Object.entries(damaged)) writeFileSync(join(rootDir, path), text);
const { id } = await createBackup({ to: backups, withOriginals: false });

interface Target { readonly root: string; readonly library: string; readonly keys: string; readonly media: string; readonly env: NodeJS.ProcessEnv }
/** Another machine, as far as occ can tell. */
function target(name: string, library = join(TEST_ROOT, name, 'data')): Target {
  const root = join(TEST_ROOT, name);
  return {
    root, library, keys: join(library, 'project-store-auth-v1', 'machines'), media: join(library, 'media', 'uploads'),
    env: { HOME: root, USERPROFILE: root, OPENCHATCUT_DATA_DIR: library, OPENCHATCUT_SETTINGS_FILE: join(library, 'settings.env') },
  };
}
const restore = ({ env, library }: Target, args: readonly string[] = [], options: { from?: string; killAt?: number } = {}): Promise<Occ> => occ(
  ['backup', 'restore', '--from', options.from ?? backups, ...args],
  options.killAt === undefined ? { env } : { env: { ...env, TEST_KILL_AT: String(options.killAt), TEST_JOURNAL: join(library, 'restore.json') }, preload: KILL },
);
/** Every file and what is in it. Left out: the lock of the service, and the database, whose bytes change without its content. */
function contents(folder: string): Record<string, string> {
  if (!existsSync(folder)) return {};
  return Object.fromEntries(readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort()
    .filter((path) => statSync(join(folder, path)).isFile() && !/service\.lock|^project-store-v1\.sqlite3/.test(path))
    .map((path) => [path, createHash('sha256').update(readFileSync(join(folder, path))).digest('hex')]));
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const timelineNames = ({ library }: Target): string[] => {
  const db = new DatabaseSync(join(library, 'project-store-v1.sqlite3'), { readOnly: true });
  try {
    return (db.prepare("SELECT v FROM kv WHERE k LIKE 'project:%'").all() as Array<{ v: string }>).map(({ v }) => (JSON.parse(v) as ProjectDoc).timelines[0]!.name);
  } finally {
    db.close();
  }
};

// An empty machine. The same media, exports and projects are there afterwards.
const clean = target('clean');
{
  const { status, result } = await restore(clean);
  assert.equal(status, 0);
  assert.deepEqual([result.id, result.wasInterrupted, result.unfinishedJobs, result.revokedKeys, result.replaced, result.missing], [id, false, 2, 1, [], []]);
  assert.deepEqual(result.brokenOriginals, []);
  assert.match(result.secrets.join(), /settings/);
  assert.deepEqual(timelineNames(clean), ['Sequence 1']);
  const files = contents(clean.library);
  assert.deepEqual(files['media/uploads/inside.wav'], contents(uploadDir())['inside.wav']);
  assert.equal(Math.round(statSync(join(clean.media, 'inside.wav')).mtimeMs), Math.round(statSync(join(uploadDir(), 'inside.wav')).mtimeMs));
  assert.equal(json(join(clean.media, '.references', 'outside.wav.json')).sourcePath, original);
  for (const path of [`headless/artifacts/${projectId}/${artifact.id}.wav`, 'skills/cut.md']) assert.equal(files[path], contents(rootDir)[path]!);
  assert.deepEqual(Object.keys(files).filter((path) => /restore|replaced|\.tmp|settings/.test(path)), []);
  for (const [path, text] of Object.entries(damaged)) assert.equal(readFileSync(join(clean.library, path), 'utf8'), text);

  // Nothing of a job points to the original machine: its processes there may still run.
  const jobs = join(clean.library, 'headless', 'jobs', projectId);
  const { tempDir: _temp, phase: _phase, startedAt: _started, ...rest } = running;
  const { restoredAt, ...restored } = json(join(jobs, `${running.id}.json`));
  assert(restoredAt > 1);
  assert.deepEqual(restored, { ...rest, status: 'queued', progress: 0 });
  assert.deepEqual(json(join(jobs, `${paying.id}.json`)).paid, paying.paid);
  assert.deepEqual(json(join(jobs, `${done.id}.json`)), done);
  const { input, leftovers } = json(join(clean.library, 'headless', 'job-inputs', projectId, `${running.id}.json`));
  assert.deepEqual(input, { file: join(clean.media, 'inside.wav'), similar: `${uploadDir()}-old/x.wav` });
  assert.deepEqual(leftovers, [join(clean.media, 'export-references', 'x')]);
  assert(!existsSync(join(clean.library, 'headless', 'job-inputs', projectId, running.id)));

  for (const { key } of [laptop, phone]) assert(json(join(clean.keys, `${key.id}.json`)).revokedAt > 1);
  if (process.platform !== 'win32') {
    for (const path of ['project-store-v1.sqlite3', `headless/jobs/${projectId}/${running.id}.json`]) assert.equal(statSync(join(clean.library, path)).mode & 0o077, 0);
  }
}

// It has a library now, which only --replace moves aside.
{
  const before = contents(clean.library);
  const { status, error } = await restore(clean);
  assert.deepEqual([status !== 0, error!.code], [true, 'conflict']);
  assert.match(error!.message, /--replace/);
  assert.deepEqual(contents(clean.library), before);
}

/** A library in use, which has changed since the backup. */
function makeUsed(there: Target): void {
  rmSync(there.library, { recursive: true, force: true });
  cpSync(clean.library, there.library, { recursive: true });
  const db = new DatabaseSync(join(there.library, 'project-store-v1.sqlite3'));
  db.exec(`UPDATE kv SET v = json_set(v, '$.timelines[0].name', 'After') WHERE k LIKE 'project:%'`);
  db.close();
  rmSync(join(there.library, 'headless', 'artifacts'), { recursive: true });
  mkdirSync(join(there.library, 'headless', 'uploads', projectId), { recursive: true });
  writeFileSync(join(there.library, 'headless', 'uploads', projectId, 'later.json'), '{}');
  writeFileSync(join(there.library, 'run-recovery-v1.sqlite3'), 'turns');
  writeFileSync(join(there.library, 'upload-post-publishes.json'), '{"b":"later","c":"later"}');
  writeFileSync(join(there.media, 'inside.wav'), 'changed');
  writeFileSync(join(there.media, 'later.wav'), 'later');
  const reference = join(there.media, '.references', 'outside.wav.json');
  const moved = join(there.root, 'moved.wav');
  cpSync(original, moved);
  writeFileSync(reference, JSON.stringify({ ...json(reference), sourcePath: moved }));
  // The phone was used again after the backup, and the laptop was lost.
  const [first, second] = [laptop, phone].map(({ key }) => join(there.keys, `${key.id}.json`));
  writeFileSync(first!, JSON.stringify({ ...json(first!), revokedAt: 77 }));
  writeFileSync(second!, JSON.stringify({ ...json(second!), name: 'phone, later' }));
}

const inUse = target('in-use');
makeUsed(inUse);
{
  const before = contents(inUse.library);
  // Somebody else has it open.
  const db = new DatabaseSync(join(inUse.library, 'project-store-v1.sqlite3'));
  db.exec('PRAGMA journal_mode = WAL; BEGIN');
  db.prepare('SELECT count(*) FROM kv').get();
  assert.match((await restore(inUse, ['--replace'])).error!.message, /has this library open/);
  db.close();

  // A backup of which one byte is wrong, and one that was cut off.
  for (const [name, damage] of Object.entries({
    flipped: (path: string) => { const bytes = readFileSync(path); bytes[50]! ^= 1; writeFileSync(path, bytes); },
    gone: (path: string) => rmSync(path),
  })) {
    const from = join(TEST_ROOT, name);
    cpSync(backups, from, { recursive: true });
    // The one that is written last.
    const { sha256 } = (await (await openRepository(from)).manifest(id)).files.find(({ path }) => path === 'inside.wav')!;
    damage(join(from, 'objects', sha256.slice(0, 2), sha256));
    assert.equal((await restore(inUse, ['--replace'], { from })).error!.code, 'checksum_mismatch');
  }
  // One from a newer version, which this one would misread.
  const newer = join(TEST_ROOT, 'newer');
  const own = new DatabaseSync(join(rootDir, 'project-store-v1.sqlite3'));
  own.exec(`PRAGMA user_version = ${LIBRARY_FORMAT + 1}`);
  await createBackup({ to: newer, withOriginals: false });
  own.exec(`PRAGMA user_version = ${LIBRARY_FORMAT}`);
  own.close();
  assert.match((await restore(inUse, ['--replace'], { from: newer })).error!.message, /newer version/);
  assert.deepEqual(contents(inUse.library), before);
  assert.deepEqual(timelineNames(inUse), ['After']);
}

/** What a finished restore into a used library looks like. */
function assertReplaced(there: Target): void {
  const replaced = readdirSync(there.library).filter((name) => name.startsWith('replaced-'));
  assert.equal(replaced.length, 1);
  const aside = join(there.library, replaced[0]!);
  assert.deepEqual(timelineNames(there), ['Sequence 1']);
  assert.deepEqual(timelineNames({ ...there, library: aside }), ['After']);
  assert.deepEqual(readdirSync(aside).filter((name) => !/-(?:wal|shm)$/.test(name)).sort(), ['headless', 'project-store-v1.sqlite3', 'run-recovery-v1.sqlite3', 'skills', 'upload-post-publishes.json']);
  assert.deepEqual(readdirSync(join(aside, 'headless')).sort(), ['job-inputs', 'jobs', 'uploads']);
  assert(!existsSync(join(there.library, 'run-recovery-v1.sqlite3')), 'its paid requests would be sent again');
  assert(!existsSync(join(there.library, 'headless', 'uploads')));
  assert(existsSync(join(there.library, 'headless', 'artifacts', projectId, `${artifact.id}.wav`)));
  // Media is added and replaced, and none goes away.
  assert.equal(contents(there.media)['inside.wav'], contents(uploadDir())['inside.wav']);
  assert.equal(readFileSync(join(there.media, replaced[0]!, 'inside.wav'), 'utf8'), 'changed');
  assert.equal(readFileSync(join(there.media, 'later.wav'), 'utf8'), 'later');
  assert.equal(json(join(there.media, '.references', 'outside.wav.json')).sourcePath, join(there.root, 'moved.wav'));
  // What was published since then stays known.
  assert.deepEqual(json(join(there.library, 'upload-post-publishes.json')), { a: 'backup', b: 'later', c: 'later' });
  assert(!existsSync(join(there.library, 'restore.json')));
  for (const folder of [there.library, there.media, dirname(there.keys)]) assert(!existsSync(join(folder, '.restore')));
}
{
  const { result } = await restore(inUse, [id, '--replace', '--keep-keys']);
  assert.equal(result.revokedKeys, 0);
  assert.equal(result.replaced.length, 3);
  assertReplaced(inUse);
  // The backup does not know that the laptop was lost since.
  assert.equal(json(join(inUse.keys, `${laptop.key.id}.json`)).revokedAt, 77);
  assert.equal(json(join(inUse.keys, `${phone.key.id}.json`)).name, 'phone, later');
}
{
  const moved = target('keeps-keys');
  await restore(moved, ['--keep-keys']);
  assert.equal(json(join(moved.keys, `${laptop.key.id}.json`)).revokedAt, undefined);
  assert.equal(typeof json(join(moved.keys, `${phone.key.id}.json`)).revokedAt, 'number');
}

// Another file has the path of the original here. Taking it for the original would show other pictures.
{
  const there = target('same-path');
  const bytes = readFileSync(original);
  writeWav(original, 0.9, 5);
  assert.deepEqual((await restore(there)).result.brokenOriginals, [{ name: 'outside.wav', sourcePath: original }]);
  writeFileSync(original, bytes);
}
// Where nobody can tell any more what was published, nothing may be published.
{
  const there = target('unknown-publishes');
  makeUsed(there);
  writeFileSync(join(there.library, 'upload-post-publishes.json'), '{');
  assert.equal((await restore(there, ['--replace'])).status, 0);
  assert.equal(readFileSync(join(there.library, 'upload-post-publishes.json'), 'utf8'), '{');
}

// Stopped before every single step, here in this process because there are many. Until the restore is finished
// nobody can use the library, and the next one finishes it.
let steps = 0;
{
  closeSqliteProjectStore();
  const own = target('.', rootDir);
  const { rename, rm } = fs.promises;
  const journal = restoreJournal(rootDir);
  for (let isStopped = true; isStopped; steps += 1) {
    makeUsed(own);
    let left = steps;
    const step = () => {
      if (existsSync(journal) && (left -= 1) < 0) throw new Error('stopped');
    };
    fs.promises.rename = async (...args) => { step(); return rename(...args); };
    fs.promises.rm = async (...args) => { step(); return rm(...args); };
    syncBuiltinESMExports();
    isStopped = await restoreBackup({ from: backups, replace: true, keepKeys: false }).then(() => false, (error: Error) => {
      assert.equal(error.message, 'stopped');
      return true;
    });
    Object.assign(fs.promises, { rename, rm });
    syncBuiltinESMExports();
    if (isStopped) {
      await assert.rejects(getStoredEntry('any'), /interrupted.*occ backup restore/s);
      // Whatever it is told to do now.
      const finished = await restoreBackup({ replace: false, keepKeys: true });
      assert.deepEqual([finished.id, finished.wasInterrupted], [id, true]);
    }
    assertReplaced(own);
  }
  assert(steps > 15, `only ${steps} steps`);
}
// And killed for real.
for (const killAt of [0, Math.floor(steps / 2)]) {
  const there = target(`killed-${killAt}`);
  makeUsed(there);
  assert.equal((await restore(there, ['--replace'], { killAt })).signal, 'SIGKILL');
  assert.match((await occ(['project', 'list'], { env: there.env })).error!.message, /interrupted.*occ backup restore/s);
  assert.equal((await occ(['backup', 'restore'], { env: there.env })).result.wasInterrupted, true);
  assertReplaced(there);
}

// Killed before the first one. Nothing has changed then, and the next restore starts over.
{
  const there = target('staged');
  mkdirSync(join(there.library, '.restore'), { recursive: true });
  writeFileSync(join(there.library, '.restore', 'half'), 'x');
  assert.equal((await restore(there)).status, 0);
  assert(!existsSync(join(there.library, '.restore')));
}

// Mistakes, each with a word on what to do.
{
  const nowhere = target('nowhere');
  assert.match((await occ(['backup', 'restore'], { env: nowhere.env })).error!.message, /--from/);
  assert.equal((await restore(nowhere, ['20200101T000000000Z'])).error!.code, 'not_found');
  assert.equal((await restore(nowhere, ['../x'])).error!.code, 'not_found');
  assert.equal((await restore(nowhere, [], { from: join(TEST_ROOT, 'nothing') })).error!.code, 'not_found');
  assert(!existsSync(join(nowhere.library, 'project-store-v1.sqlite3')));
}

// The rest of the command.
{
  const env = target('command').env;
  const { result: [listed] } = await occ(['backup', 'list', '--from', backups], { env });
  assert.deepEqual([listed.id, listed.originals, listed.originalsStored, listed.missing], [id, 1, 0, []]);
  assert.deepEqual((await occ(['backup', 'verify', '--from', backups], { env })).result, { verified: [id] });
  const flipped = await occ(['backup', 'verify', '--from', join(TEST_ROOT, 'flipped')], { env });
  assert.deepEqual([flipped.status, flipped.error!.code], [1, 'checksum_mismatch']);
  assert.match(flipped.error!.message, new RegExp(`damaged {2}objects.*${id}: `));
  const own = { HOME: TEST_ROOT };
  const { result: second } = await occ(['backup', 'create', '--to', backups], { env: own });
  // A damaged list of files says what to do, and hides no other backup.
  const partly = join(TEST_ROOT, 'partly');
  cpSync(backups, partly, { recursive: true });
  writeFileSync(join(partly, 'snapshots', `${second.id}.json`), '{');
  const list = await occ(['backup', 'list', '--from', partly], { env });
  assert.deepEqual([list.status, list.result.map((one: { id: string }) => one.id)], [1, [id]]);
  for (const { error } of [list, await occ(['backup', 'verify', '--from', partly], { env })]) assert.match(error!.message, new RegExp(`delete snapshots/${second.id}`));
  assert.deepEqual((await occ(['backup', 'prune', '--from', backups, '--keep', '1'], { env })).result.removed, [id]);
  assert.deepEqual((await occ(['backup', 'list', '--from', backups], { env })).result.map((one: { id: string }) => one.id), [second.id]);
  assert.equal((await occ(['backup', 'prune', '--from', backups, '--keep', '0'], { env })).status, 2);
  assert.equal((await occ(['backup', 'create'], { env: own })).status, 2);
}

console.log('restore.verify: ok');
