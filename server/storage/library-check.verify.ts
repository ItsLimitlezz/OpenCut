// `occ verify`: what it finds in a damaged library, what it calls unused, and that it only reads.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { artifactFile, storeArtifact } from '../headless/artifacts.ts';
import { uploadDir } from '../media-dir.ts';
import { mediaReferenceManifestPath, registerMediaReference } from '../media-references.ts';
import { EXPORT_MEDIA } from '../plugins/export-plan.ts';
import { DEFAULT_ROOT_DIR as PLUGINS } from '../plugins/extension-store.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { checkLibrary, type LibraryReport } from './library-check.ts';
import { closeSqliteProjectStore, storePath } from './sqlite-store.ts';
import { restoreJournal } from './unfinished-restore.ts';

assert.equal(await checkLibrary(), null, 'there is no library yet');

const src = (name: string) => `/media/uploads/${name}`;
const upload = (name: string) => writeFileSync(join(uploadDir(), name), 'bytes');
const check = async (): Promise<LibraryReport> => (await checkLibrary())!;
const codes = ({ problems }: LibraryReport) => problems.map(({ code, file }) => [code, file?.split('/').at(-1)]);

const { id: projectId, revision } = await createTestProject('Interview');
const key = `project:${projectId}`;
const doc = (await getStoredEntry(key)).value as ProjectDoc;
const asset = (name: string) => ({ id: name, name, kind: 'video', src: src(name), durationInFrames: 30 });
mkdirSync(uploadDir(), { recursive: true });

// Used by the project, a version of it, a pending proposal, a frozen job and a plugin, or made from such a file.
// The code only makes names out of others, so it is no reason to miss a file.
const code = 'const url = `/media/uploads/${name}.png`;';
await setStoredEntry(key, { ...doc, code, assets: ['cut.mp4', 'far.mp4', 'my clip.mp4'].map(asset) });
await setStoredEntry(`versions:${projectId}`, [{ id: 'v1', doc: { version: 999, clip: src('old-version.mp4') } }]);
const original = join(TEST_ROOT, 'original.mp4');
writeFileSync(original, 'far away');
await registerMediaReference(uploadDir(), 'far.mp4', original);
/** The service has its own store for each of these, which decides whether a record is usable. */
const write = async (kind: string, record: object): Promise<string> => {
  const id = randomUUID();
  const folder = join(runtimeProfile().rootDir, 'headless', kind, projectId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.json`), JSON.stringify({ id, projectId, createdAt: 1, ...record }));
  return join(folder, `${id}.json`);
};
await write('proposal-contents', { edits: [], changes: [], doc: { src: src('proposed.mp4') } });
await write('job-inputs', { input: { src: src('frozen.wav') }, leftovers: [] });
const call = { runId: 'run-1', toolCallId: 'call-1', status: 'pending' };
const action = { ...call, tool: 'publish', revision, requestSha256: 'x', input: { video: src('published.mp4') } };
await write('actions', action);
await write('questions', { ...call, fields: [] });
mkdirSync(join(PLUGINS, 'looks'), { recursive: true });
writeFileSync(join(PLUGINS, 'looks', 'plugin.json'), JSON.stringify({ cubeUrls: { warm: src('warm.cube') } }));
const used = ['cut.mp4', 'my clip.mp4', 'old-version.mp4', 'proposed.mp4', 'frozen.wav', 'published.mp4', 'warm.cube', 'cut.mov', 'cut.normalized.mp4', 'far.preview.jpg', 'cut.alpha.webm'];
[...used, '.cut.normalized.mp4.normalization.json', '.half.part'].forEach(upload);
mkdirSync(join(uploadDir(), '.preview'));

const sourcePath = join(TEST_ROOT, 'render.mp4');
writeFileSync(sourcePath, 'rendered');
const artifact = await storeArtifact({ projectId, jobId: randomUUID(), revision, sourcePath, name: 'Final.mp4', media: EXPORT_MEDIA.h264 });

assert.deepEqual(await check(), { libraryFormat: 1, projects: 1, problems: [], unused: [] });

// Unused files are named with their size, and are no problem. The list of copies in a bucket has every file, used or not.
upload('left.mp4');
writeFileSync(join(runtimeProfile().rootDir, 'headless/cloud-media.json'), JSON.stringify({ bucket: 'account/bucket', files: { 'left.mp4': '5-1' } }));
await registerMediaReference(uploadDir(), 'left-far.mp4', original);
assert.deepEqual(await check(), {
  libraryFormat: 1, projects: 1, problems: [], unused: [{ name: 'left-far.mp4', sizeBytes: 0 }, { name: 'left.mp4', sizeBytes: 5 }],
});

const occ = (...args: string[]) => {
  const cli = join(import.meta.dirname, '../../cli/main.ts');
  return spawnSync(process.execPath, ['--import', 'tsx', cli, 'verify', ...args], { encoding: 'utf8' });
};
{
  const { status, stdout, stderr } = occ();
  assert.deepEqual([status, stderr], [0, '']);
  assert.match(stdout, /^1 projects, library format 1\nunused {3}left-far\.mp4 .*\nunused {3}left\.mp4 .*\nNothing uses these 2 media files/);
}

// Media that is gone, wherever it was. A version that lacks some is no problem of the project.
rmSync(original);
rmSync(join(uploadDir(), 'my clip.mp4'));
rmSync(join(uploadDir(), 'old-version.mp4'));
{
  const report = await check();
  assert.deepEqual(codes(report), [['media_missing', 'far.mp4'], ['media_missing', 'my clip.mp4']]);
  assert(report.problems[0]!.message.includes(`"Interview" uses far.mp4, but its original ${original} is gone`));
  assert.equal(report.problems[0]!.projectId, projectId);
}
upload('my clip.mp4');
rmSync(mediaReferenceManifestPath(uploadDir(), 'far.mp4'));
upload('far.mp4');
assert.deepEqual(codes(await check()), []);

// Exports that are cut off or gone, and a record that nobody can read.
writeFileSync(artifactFile(artifact), 'rend');
assert.match((await check()).problems[0]!.message, /"Final\.mp4" is incomplete/);
rmSync(artifactFile(artifact));
const damaged = await write('proposal-contents', {});
writeFileSync(damaged, '{"id":');
assert.deepEqual(codes(await check()), [['damaged_record', damaged.split('/').at(-1)], ['artifact_missing', artifactFile(artifact).split('/').at(-1)]]);
writeFileSync(artifactFile(artifact), 'rendered');
rmSync(damaged);
// Records that the service would leave out without telling anybody.
for (const [kind, record] of [
  ['actions', { ...action, status: 'sent' }], ['actions', { ...action, projectId: 'other' }], ['questions', call], ['proposals', call],
] as const) {
  const path = await write(kind, record);
  assert.deepEqual((await check()).problems, [{ code: 'damaged_record', message: `${path} is damaged or from a newer version, so the service leaves it out.`, file: path }]);
  rmSync(path);
}

// Projects that nobody can see or open.
closeSqliteProjectStore();
const db = new DatabaseSync(storePath());
const store = db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)');
store.run('projects', JSON.stringify([{ id: projectId, name: 'Interview' }, { id: 'gone', name: 'Gone' }, { id: 'newer', name: 'Newer' }]));
store.run('project:newer', JSON.stringify({ version: 999, src: src('left.mp4') }));
store.run('project:hidden', JSON.stringify(doc));
store.run('chat:gone', '{');
{
  const report = await check();
  assert.deepEqual(report.problems.map(({ code, projectId: project }) => [code, project]), [
    ['damaged_record', undefined], ['project_missing', 'gone'], ['project_unreadable', 'newer'], ['project_unlisted', 'hidden'],
  ]);
  assert.deepEqual(report.unused.map(({ name }) => name), ['left-far.mp4'], 'what a newer document uses is used');
}

// Nothing in the library changes, and --json says the same with the exit code of a failure.
{
  const { rootDir } = runtimeProfile();
  const state = () => Object.fromEntries(readdirSync(rootDir, { recursive: true }).map(String).filter((name) => !/-(?:shm|wal)$/.test(name)).sort().map((name) => {
    const info = statSync(join(rootDir, name));
    return [name, info.isFile() ? `${info.mtimeMs} ${createHash('sha256').update(readFileSync(join(rootDir, name))).digest('hex')}` : 'folder'];
  }));
  const before = state();
  const { status, stdout, stderr } = occ('--json');
  assert.equal(status, 1);
  const report = JSON.parse(stdout);
  assert.deepEqual([report.ok, report.problems.length, report.unusedBytes], [false, 4, 0]);
  assert.match(JSON.parse(stderr).error.message, /4 problems/);
  assert.deepEqual(state(), before);
}

// Half of one library and half of another.
{
  const journal = restoreJournal(runtimeProfile().rootDir);
  writeFileSync(journal, '{}');
  const { status, stderr } = occ('--json');
  assert.equal(status, 1);
  assert.match(JSON.parse(stderr).error.message, /occ backup restore/);
  rmSync(journal);
}

// A damaged database says nothing about what is unused.
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
db.close();
const bytes = readFileSync(storePath());
bytes.fill(0xff, 4096, bytes.length);
writeFileSync(storePath(), bytes);
{
  const report = await check();
  assert.deepEqual(codes(report), [['damaged_database', 'project-store-v1.sqlite3']]);
  assert.deepEqual([report.libraryFormat, report.unused], [null, []]);
}
writeFileSync(storePath(), 'not a database, but long enough to look at');
assert.deepEqual(codes(await check()), [['damaged_database', 'project-store-v1.sqlite3']]);

console.log('library-check.verify: ok');
