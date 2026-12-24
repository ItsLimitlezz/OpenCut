// What a backup of a working library holds, what it leaves out, and what checking and pruning find.
import { createTestProject, refused, TEST_ROOT, writeWav } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { artifactStore, storeArtifact } from '../headless/artifacts.ts';
import { attemptFolder, inputPath, inputStore, type Job, jobStore } from '../headless/job-record.ts';
import { issueMachineKey } from '../headless/machine-keys.ts';
import { claimFile } from '../headless/service-lock.ts';
import { mcpTokenPath } from '../mcp-token.ts';
import { uploadDir } from '../media-dir.ts';
import { registerMediaReference } from '../media-references.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { checkDatabase } from '../storage/sqlite-copy.ts';
import { restoreJournal } from '../storage/unfinished-restore.ts';
import { createBackup } from './create.ts';
import type { Manifest } from './manifest.ts';
import { openRepository } from './repository.ts';

const { rootDir } = runtimeProfile();
const to = join(TEST_ROOT, 'backups');
const create = (withOriginals = false) => createBackup({ to, withOriginals });
const objects = () => readdirSync(join(to, 'objects'), { recursive: true, encoding: 'utf8' }).filter((path) => path.length > 3);
const paths = ({ files }: Manifest, area = 'library') => files.filter((file) => file.area === area).map(({ path }) => path).sort();

await refused(create(), 'not_found', /no library/);
const { id: projectId, revision } = await createTestProject();
await refused(createBackup({ to: join(rootDir, 'backups'), withOriginals: false }), 'invalid_request', /inside the library/);
mkdirSync(join(TEST_ROOT, 'photos'));
writeFileSync(join(TEST_ROOT, 'photos', 'one.jpg'), 'x');
await refused(createBackup({ to: join(TEST_ROOT, 'photos'), withOriginals: false }), 'conflict', /other files/);

// Media in the library, media that stayed where it was, and media that is gone.
const footage = join(TEST_ROOT, 'footage');
mkdirSync(footage);
mkdirSync(uploadDir(), { recursive: true });
writeWav(join(uploadDir(), 'inside.wav'));
writeWav(join(footage, 'take 1.wav'), 0.5, 2);
await registerMediaReference(uploadDir(), 'outside.wav', join(footage, 'take 1.wav'));
const key = `project:${projectId}`;
const doc = (await getStoredEntry(key)).value as ProjectDoc;
const clip = (name: string) => ({ ...doc.timelines[0]!.items[0]!, id: name, kind: 'audio' as const, src: `/media/uploads/${name}` });
await setStoredEntry(key, { ...doc, timelines: [{ ...doc.timelines[0]!, items: ['inside.wav', 'outside.wav', 'gone%20now.wav'].map(clip) }] });

// A finished export, and one that runs.
const sourcePath = join(TEST_ROOT, 'cut.wav');
writeWav(sourcePath);
const artifact = await storeArtifact({ projectId, jobId: randomUUID(), revision, sourcePath, name: 'cut.wav', media: { mime: 'audio/wav', ext: 'wav' } });
const link = join(uploadDir(), 'export-references', randomUUID());
mkdirSync(dirname(link));
symlinkSync(footage, link);
const job: Job = {
  id: randomUUID(), projectId, kind: 'export', status: 'running', revision, createdAt: 1, createdBy: { id: 'operator', name: 'operator' },
  progress: 0.5, attempt: 1, interruptions: 0, request: { projectId }, tempDir: '/tmp/occ-job-x',
};
await jobStore.write(job);
await inputStore.write({ id: job.id, projectId, createdAt: 1, input: { src: `/media/uploads/export-references/${link.slice(-36)}/take%201.wav` }, leftovers: [link] });
mkdirSync(attemptFolder(job), { recursive: true });
writeFileSync(join(attemptFolder(job), 'output.mp4'), 'half');
await issueMachineKey({ name: 'laptop', scopes: ['read'] });

const providerKeys = process.env.OPENCHATCUT_PROVIDER_KEYS_FILE = join(TEST_ROOT, 'secrets', 'provider-keys.env');
for (const [path, content] of Object.entries({
  [runtimeProfile().keystorePath]: 'OPENAI_API_KEY=very-secret-1', [mcpTokenPath()]: 'very-secret-2',
  [join(rootDir, 'xai-oauth-session.json')]: '{"token":"very-secret-3"}', [providerKeys]: 'LLM_ANTHROPIC_API_KEY=very-secret-4',
})) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
for (const [path, content] of Object.entries({
  'run-recovery-v1.sqlite3': 'unfinished turns', 'skills/cut/SKILL.md': 'skill', 'plugins/index.json': '[]', 'upload-post-publishes.json': '{}',
  'headless/logs/service.log': 'log', 'headless/jobs/half.tmp': 'half',
})) {
  mkdirSync(dirname(join(rootDir, path)), { recursive: true });
  writeFileSync(join(rootDir, path), content);
}
writeFileSync(join(uploadDir(), '.inside.wav.part'), 'half');

// Another process writes all the time. The backup still ends, and what it holds is whole.
const writer = spawn(process.execPath, ['-e', `
  const db = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(join(rootDir, 'project-store-v1.sqlite3'))});
  db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS noise (v)');
  const insert = db.prepare('INSERT INTO noise VALUES (?)');
  for (let i = 0; i < 2000; i += 1) insert.run('x'.repeat(5000));
  console.log('ready');
  for (;;) insert.run('x'.repeat(100));
`], { stdio: ['ignore', 'pipe', 'inherit'] });
process.once('exit', () => writer.kill('SIGKILL'));
await once(writer.stdout, 'data');
const first = await create();
assert.equal(writer.exitCode, null);
writer.kill('SIGKILL');
await once(writer, 'exit');
const repository = await openRepository(to);
const copy = join(TEST_ROOT, 'copy.sqlite3');
await repository.extract(first.files.find(({ path }) => path === 'project-store-v1.sqlite3')!, copy);
await checkDatabase(copy);
{
  const db = new DatabaseSync(copy);
  assert((db.prepare('SELECT count(*) AS n FROM noise').get() as { n: number }).n >= 2000);
  assert.match((db.prepare('SELECT v FROM kv WHERE k = ?').get(key) as { v: string }).v, /outside\.wav/);
  db.close();
}

assert.deepEqual(paths(first), [
  'project-store-v1.sqlite3', 'upload-post-publishes.json', 'plugins/index.json', 'skills/cut/SKILL.md',
  `headless/jobs/${projectId}/${job.id}.json`, `headless/job-inputs/${projectId}/${job.id}.json`,
  `headless/artifacts/${projectId}/${artifact.id}.json`, `headless/artifacts/${projectId}/${artifact.id}.wav`,
].sort());
assert.deepEqual(paths(first, 'media'), ['inside.wav']);
assert.equal(paths(first, 'keys').length, 1);
assert.deepEqual(first.missing, ['gone now.wav']);
assert.deepEqual(first.originals.map(({ name, isStored }) => [name, isStored]), [['outside.wav', false]]);
assert.match(first.originals[0]!.sha256!, /^[0-9a-f]{64}$/);
assert.equal(first.secrets.length, 4);
assert.match(first.secrets.join(), /OPENCHATCUT_PROVIDER_KEYS_FILE/);
for (const path of objects()) assert.doesNotMatch(readFileSync(join(to, 'objects', path), 'latin1'), /very-secret|unfinished turns/);
{
  // The link of the export only means something on this machine.
  const input = first.files.find(({ path }) => path.startsWith('headless/job-inputs/'))!;
  assert.match(await repository.readObject(input), /"src":"\/media\/uploads\/outside\.wav"/);
}
if (process.platform !== 'win32') assert.equal(statSync(to).mode & 0o077, 0);

// The next one only adds what changed, and does not even read the rest.
{
  await create(); // With all that the other process wrote.
  const before = objects();
  const next = await create();
  assert.deepEqual(objects().filter((path) => !before.includes(path)), []);
  writeWav(join(uploadDir(), 'new.wav'), 0.5, 3);
  renameSync(join(uploadDir(), 'inside.wav'), join(uploadDir(), 'inside.wav.old'));
  writeWav(join(uploadDir(), 'inside.wav'), 0.7, 4);
  rmSync(join(uploadDir(), 'inside.wav.old'));
  assert(next.id > first.id);
  await create();
  assert.equal(objects().length, before.length + 2);
}

// With the originals, which are then stored like other media.
{
  const { originals } = await create(true);
  assert.equal(originals[0]!.isStored, true);
  assert(await repository.has({ sha256: originals[0]!.sha256!, sizeBytes: originals[0]!.sizeBytes! }));
}

// An export that is deleted while the backup runs takes its record along, and one that ends only its links.
{
  const { list } = artifactStore;
  const file = join(artifactStore.directory(projectId), `${artifact.id}.wav`);
  const temporary = Object.getPrototypeOf(repository).temporary as () => Promise<string>;
  let calls = 0;
  Object.getPrototypeOf(repository).temporary = function (this: unknown) {
    // The database comes first, and the records are read by then.
    if ((calls += 1) === 1) for (const path of [file, link]) rmSync(path);
    return temporary.call(this);
  };
  const manifest = await create();
  Object.getPrototypeOf(repository).temporary = temporary;
  assert.equal((await list(projectId)).length, 1);
  assert.deepEqual(paths(manifest).filter((path) => path.includes('artifacts')), []);
  assert.match(await repository.readObject(manifest.files.find(({ path }) => path.startsWith('headless/job-inputs/'))!), /outside\.wav/);
}

// Records that change while the database is being taken do not fit to it, so they are read again.
{
  const { exec } = DatabaseSync.prototype;
  let changes = 0;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql.endsWith('BEGIN') && (changes += 1) < 3) {
      writeFileSync(join(jobStore.directory(projectId), `${job.id}.json`), JSON.stringify({ ...job, attempt: 10 + changes }));
    }
    return exec.call(this, sql);
  };
  const manifest = await create();
  DatabaseSync.prototype.exec = exec;
  assert.equal(changes, 3);
  assert.equal(JSON.parse(await repository.readObject(manifest.files.find(({ path }) => path.startsWith('headless/jobs/'))!)).attempt, 12);
}

// Two at once would get in each other's way. What a killed one was writing goes away with the next.
{
  const half = join(to, 'tmp', 'half');
  mkdirSync(dirname(half), { recursive: true });
  writeFileSync(half, 'x');
  const release = claimFile(join(to, 'lock'), '');
  await refused(create(), 'conflict', /still running/);
  assert(existsSync(half));
  release();
  await create();
  assert(!existsSync(half));
}
writeFileSync(restoreJournal(rootDir), '{}');
await assert.rejects(create(), /interrupted/);
rmSync(restoreJournal(rootDir));

// Pruning keeps the newest and what they need. A damaged list of files stops it: it may name what is needed.
{
  const ids = await repository.ids();
  const kept = await Promise.all(ids.slice(0, 2).map((id) => repository.manifest(id)));
  const { removed, freedBytes } = await repository.prune(2);
  assert.deepEqual(removed, ids.slice(2));
  assert(freedBytes > 0);
  assert.deepEqual(await repository.verify(kept), []);
  assert.deepEqual(new Set(objects().map((path) => path.slice(3))), new Set(kept.flatMap(({ files, originals }) => [
    ...files.map(({ sha256 }) => sha256), ...originals.filter(({ isStored }) => isStored).map(({ sha256 }) => sha256!),
  ])));
  const list = join(to, 'snapshots', `${ids[0]}.json`);
  const text = readFileSync(list, 'utf8');
  writeFileSync(list, text.replace('inside.wav', 'outside.wav'));
  await refused(repository.manifest(ids[0]!), 'checksum_mismatch', /damaged/);
  await refused(repository.prune(1), 'checksum_mismatch');
  assert.deepEqual(await repository.ids(), ids.slice(0, 2));
  writeFileSync(list, text);
}

// A single wrong byte is found, and so is a file that is gone.
{
  const [id] = await repository.ids();
  const manifest = await repository.manifest(id!);
  const [damaged, missing] = manifest.files.filter(({ area }) => area === 'media');
  const file = ({ sha256 }: { sha256: string }) => join(to, 'objects', sha256.slice(0, 2), sha256);
  const bytes = readFileSync(file(damaged!));
  bytes[100]! ^= 1;
  writeFileSync(file(damaged!), bytes);
  rmSync(file(missing!));
  const problems = await repository.verify([manifest]);
  assert.deepEqual(problems.map(({ problem, usedBy }) => [problem, usedBy]).sort(), [
    ['damaged', [`${id}: ${damaged!.path}`]], ['missing', [`${id}: ${missing!.path}`]],
  ]);
  await refused(repository.extract(damaged!, join(TEST_ROOT, 'out.wav')), 'checksum_mismatch');
  // Once the damaged one is deleted too, the next backup stores both again.
  rmSync(join(to, problems.find(({ problem }) => problem === 'damaged')!.file));
  assert.deepEqual(await repository.verify([await create()]), []);
}
appendFileSync(join(to, 'format.json'), ' ');
await refused(openRepository(to), 'conflict', /newer version/);
assert(existsSync(inputPath(job)));

console.log('backup.verify: ok');
