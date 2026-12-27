// Which media the server offers to delete: nothing that anything in the library still names, nothing new, and at
// the moment of the deletion it looks again.
import { createTestProject, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { defaultRunRecoveryStorePath } from '../agent-runs/run-recovery-store-records.ts';
import { uploadDir } from '../media-dir.ts';
import { mediaReferenceManifestPath, registerMediaReference } from '../media-references.ts';
import { DEFAULT_ROOT_DIR as PLUGINS } from '../plugins/extension-store.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { closeSqliteProjectStore, storePath } from '../storage/sqlite-store.ts';
import { recordMedia } from '../web/media-access.ts';
import { deleteUnusedMedia, unusedMedia } from './media-cleanup.ts';
import { rememberPurged } from './purged-media.ts';

const DAY = 24 * 60 * 60 * 1000;
// What is written now is two days old for the service.
const now = Date.now() + 2 * DAY;
mock.timers.enable({ apis: ['Date'], now });

mkdirSync(uploadDir(), { recursive: true });
const put = (name: string) => { writeFileSync(join(uploadDir(), name), name); return name; };
const has = (name: string) => existsSync(join(uploadDir(), name));
const offered = async () => (await unusedMedia()).map(({ name }) => name);
const src = (name: string) => `/media/uploads/${encodeURIComponent(name)}`;
const record = (kind: string, value: object | string, owner = 'p1') => {
  const path = join(runtimeProfile().rootDir, 'headless', kind, owner, `${randomUUID()}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
};
const { id } = await createTestProject();
const { id: trashed } = await createTestProject('In the trash');
const { value: doc } = await getStoredEntry(`project:${id}`) as { value: object };
await withAtomicProjectStore((store) => {
  const projects = store.readEntry('projects').value as Array<{ id: string }>;
  store.writeEntry('projects', projects.map((project) => (project.id === trashed ? { ...project, deletedAt: 1 } : project)));
});

// Every place where a file can be in use, one file for each.
const used: Record<string, string> = {
  project: put('in project.mp4'), trash: put('in-trash.mov'), 'made of it': put('in-trash.normalized.mp4'), version: put('in-version.wav'),
  newer: put('in-newer.mp4'), damaged: put('in-damaged.mp4'), chat: put('in chat 100%.png'), proposal: put('in-proposal.mp4'),
  job: put('in-job.mp4'), import: put('in-import.mp4'), 'damaged record': put('in-damaged-record.mp4'), 'unfinished record': put('in-unfinished.mp4'),
  extension: put('in-extension.cube'), run: put('in-run.mp4'), code: put('Ünter wegs.png'), 'origin of a reference': put('original.mp4'),
  received: put('received.mp4'), deleted: put('of-deleted-project.mp4'), 'for the link': put('name of link.mp4'),
};
rmSync(join(uploadDir(), used['for the link']));
const outside = join(TEST_ROOT, 'outside.mp4');
writeFileSync(outside, 'outside of the library');
await registerMediaReference(uploadDir(), used['for the link'], outside);
await setStoredEntry(`project:${id}`, { ...doc, assets: [{ src: src(used.project) }, { src: src(used['for the link']) }] });
await setStoredEntry(`project:${trashed}`, { ...doc, assets: [{ src: src(used.trash) }] });
await setStoredEntry(`versions:${id}`, [{ doc: { src: src(used.version) } }]);
await setStoredEntry(`web-own:${id}:somebody:chat`, [{ text: `Look at http://edit.example${src(used.chat)}, please.` }]);
// As the agent writes code, inside JSON that is a text itself.
await setStoredEntry(`chat:${id}`, { arguments: JSON.stringify({ code: `<Img src="/media/uploads/${used.code}" />` }).replace('Ü', '\\u00dc') });
record('proposal-contents', { doc: { src: src(used.proposal) } });
record('job-inputs', { input: { links: [src(used.job)] } });
record('imports', { storedNames: [used.import] });
record('actions', `{"input":{"src":"${src(used['damaged record'])}"`);
writeFileSync(`${record('questions', {})}.tmp`, `{"src":"${src(used['unfinished record'])}`);
record('web-media', { createdAt: now - DAY / 2, name: used.received });
mkdirSync(join(PLUGINS, 'look'), { recursive: true });
writeFileSync(join(PLUGINS, 'look', 'manifest.json'), JSON.stringify({ cubeUrls: { warm: src(used.extension) } }));
await withAtomicProjectStore((store) => rememberPurged(store, 'gone', { at: now - DAY / 2, names: [used.deleted], people: [] }));
await registerMediaReference(uploadDir(), 'unused link.mp4', join(uploadDir(), used['origin of a reference']));
closeSqliteProjectStore();
{
  const db = new DatabaseSync(storePath());
  const store = db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)');
  store.run('project:newer', JSON.stringify({ version: 999, anything: [{ [`${src(used.newer)}?v=2`]: 1 }] }));
  store.run('project:damaged', `{"assets":[{"src":"${src(used.damaged)}","na`);
  db.close();
  const runs = new DatabaseSync(defaultRunRecoveryStorePath());
  runs.exec('CREATE TABLE some_runs (id INTEGER, messages TEXT)');
  runs.prepare('INSERT INTO some_runs VALUES (1, ?)').run(JSON.stringify([{ content: src(used.run) }]));
  runs.close();
}

// The proof of the rights to music belongs to it.
used.music = put('music.m4a');
used['rights to music'] = put('music.m4a.license.json');
put('unused music.m4a');
put('unused music.m4a.license.json');
await setStoredEntry(`versions:${trashed}`, [{ doc: { src: src(used.music) } }]);
// The list of copies in a bucket has every file, used or not.
const copies = JSON.stringify({ bucket: 'account/bucket', files: { 'left.mp4': '8-1', 'left over.normalized.mp4': '24-1' } });
for (const name of ['cloud-media.json', 'cloud-media.json.1.half-written.tmp']) writeFileSync(join(runtimeProfile().rootDir, 'headless', name), copies);

put('left.mp4');
put('left over.normalized.mp4');
put('received-long-ago.mp4');
record('web-media', { createdAt: now - 3 * DAY, name: 'received-long-ago.mp4' });
// Somebody may be about to use these. What was made of a new file is as new as that.
const young = [put('new.mov'), put('new.normalized.mp4')];
utimesSync(join(uploadDir(), 'new.mov'), now / 1000, now / 1000 - 3600);
put('.unfinished.mp4.part');

const free = [
  'left over.normalized.mp4', 'left.mp4', 'received-long-ago.mp4', 'unused link.mp4', 'unused music.m4a', 'unused music.m4a.license.json',
];
assert.deepEqual(await offered(), free);
const files = await unusedMedia();
assert.deepEqual(files.map(({ bytes }) => bytes), [24, 8, 21, 0, 16, 29]);
assert.deepEqual(files.map(({ isReference }) => isReference), [undefined, undefined, undefined, true, undefined, undefined]);

// Taking the sound out of the same clip again gives the same file. Until the project is saved, only its receipt says so.
put('sound.m4a');
mock.timers.setTime(now - 3 * DAY);
await recordMedia('p1', 'sound.m4a');
mock.timers.setTime(now);
assert.deepEqual(await offered(), [...free, 'sound.m4a'].sort((left, right) => left.localeCompare(right)));
await Promise.all([recordMedia('p1', 'sound.m4a'), recordMedia('p1', 'sound.m4a')]);
assert.deepEqual(await offered(), free);
assert.deepEqual(readdirSync(join(runtimeProfile().rootDir, 'headless/web-media/p1')).length, 3);

// Only what was asked for goes, and only what still nothing uses. No name leads out of the folder.
await setStoredEntry(`project:${id}`, { ...doc, assets: [{ src: src(used.project) }, { src: src(used['for the link']) }, { src: src('left.mp4') }] });
assert.deepEqual(
  await deleteUnusedMedia(['left.mp4', 'left over.normalized.mp4', 'unused link.mp4', used.trash, ...young, '../outside.mp4', 'left over.normalized.mp4', '']),
  { deleted: 2, bytes: 24, kept: 6, failed: 0 },
);
assert.deepEqual(['left.mp4', 'left over.normalized.mp4', 'received-long-ago.mp4', used.trash, ...young, used['origin of a reference']].map(has), [true, false, true, true, true, true, true]);
assert(!existsSync(mediaReferenceManifestPath(uploadDir(), 'unused link.mp4')));
assert(existsSync(outside));

// A save waits until the deletion is done, so a project cannot take up a file in between.
{
  const order: string[] = [];
  const deleting = deleteUnusedMedia(['received-long-ago.mp4']).then(() => order.push('deleted'));
  const saving = setStoredEntry(`project:${id}`, doc).then(() => order.push('saved'));
  await Promise.all([deleting, saving]);
  assert.deepEqual(order, ['deleted', 'saved']);
  assert(!has('received-long-ago.mp4'));
}

// One day later, nobody can have an open window with these any more. Everything else is still in use.
mock.timers.setTime(now + 2 * DAY);
assert.deepEqual(await offered(), [
  used.project, used['for the link'], 'left.mp4', ...young, used.deleted, used['origin of a reference'], used.received,
  'unused music.m4a', 'unused music.m4a.license.json', 'sound.m4a',
].sort((left, right) => left.localeCompare(right)));
for (const name of [used.trash, used.version, used.newer, used.damaged, used.chat, used.code]) assert(has(name), name);

// A part that nobody can read may use any file.
{
  closeSqliteProjectStore();
  writeFileSync(defaultRunRecoveryStorePath(), 'not a database, but long enough to look at');
  await assert.rejects(unusedMedia());
  await assert.rejects(deleteUnusedMedia(['left.mp4']));
  assert(has('left.mp4'));
}
assert(has('.unfinished.mp4.part'));
console.log('media-cleanup.verify: ok');
