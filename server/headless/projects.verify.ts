// Projects as a client sees them: what is listed, what a new project holds, and that
// reading one never gives away where its media is stored.
import { contextFor, createTestProject, principal } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { ApiError, OPERATOR, type ErrorCode, type JsonObject } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { projectOperations } from './operations/projects.ts';
import { requireProject } from './transaction.ts';

const dispatcher = createDispatcher(projectOperations);
/** The reply as a client gets it: JSON, so absent fields are really absent. */
async function call(name: string, args: JsonObject = {}, caller = OPERATOR): Promise<any> {
  return JSON.parse(JSON.stringify(await dispatcher.dispatch(name, args, contextFor(caller))));
}

async function refused(name: string, args: JsonObject, code: ErrorCode, caller = OPERATOR): Promise<void> {
  await assert.rejects(call(name, args, caller), (error) => error instanceof ApiError && error.code === code, `${name} ${JSON.stringify(args)}`);
}
const ids = (projects: Array<{ id: string }>): string[] => projects.map(({ id }) => id);

// An empty library, then an empty project.
assert.deepEqual(await call('list_projects'), { projects: [], nextOffset: null });
const created = await call('create_project', { name: '  First cut  ', description: 'For the launch', width: 1080, height: 1920, fps: 25 });
assert.deepEqual(Object.keys(created).sort(), ['name', 'projectId', 'revision']);
assert.equal(created.name, 'First cut');
const [listed] = (await call('list_projects')).projects;
assert.deepEqual(Object.keys(listed).sort(), ['description', 'id', 'name', 'updatedAt']);
assert.deepEqual([listed.id, listed.name, listed.description], [created.projectId, 'First cut', 'For the launch']);
const empty = await call('read_timeline', { projectId: created.projectId });
assert.deepEqual([empty.projectId, empty.name, empty.revision], [created.projectId, 'First cut', created.revision]);
assert.deepEqual([empty.timeline.name, empty.timeline.width, empty.timeline.height, empty.timeline.fps], ['Sequence 1', 1080, 1920, 25]);
assert.deepEqual([empty.timeline.durationInFrames, empty.items, empty.nextOffset], [0, [], null]);
assert.deepEqual(empty.timeline.tracks.map(({ kind }: { kind: string }) => kind), ['video']);
assert.deepEqual(await call('list_assets', { projectId: created.projectId }), {
  projectId: created.projectId, revision: created.revision, assets: [], nextOffset: null,
});

// Sizes and rates follow the external create_project tool, which rounds them.
const { projectId: rounded } = await call('create_project', { name: 'Rounded', width: 1280.4, fps: 29.97 });
const { timeline } = await call('read_timeline', { projectId: rounded });
assert.deepEqual([timeline.width, timeline.height, timeline.fps], [1280, 1080, 30]);
for (const wrong of [{}, { name: ' \n' }, { name: 'x', fps: 0.4 }, { name: 'x', width: 0 }, { name: 'x', height: -1 }, { name: 'x', fps: '30' }]) {
  await refused('create_project', wrong, 'invalid_request');
}

// Reading: the caller's page, track and timeline, and the revision an edit needs.
const { id, revision } = await createTestProject('Clips', 3);
const first = await call('read_timeline', { projectId: id, limit: 2 });
assert.deepEqual([ids(first.items), first.nextOffset, first.timeline.itemCount], [['item-0', 'item-1'], 2, 3]);
assert.equal(first.revision, revision);
const rest = await call('read_timeline', { projectId: id, limit: 2, offset: first.nextOffset });
assert.deepEqual([ids(rest.items), rest.nextOffset], [['item-2'], null]);
await refused('read_timeline', { projectId: id, timelineId: 'gone' }, 'not_found');
await refused('read_timeline', { projectId: id, trackId: 'gone' }, 'not_found');

// Assets: every field a client gets is listed here, whatever else is stored.
const HOST_PATH = '/srv/private/holiday.mp4';
const { doc } = await requireProject(id);
await setStoredEntry(`project:${id}`, {
  ...doc,
  assets: [{
    id: 'video-1', name: 'holiday.mp4', sourceFilename: 'holiday.mp4', originalFilePath: HOST_PATH, kind: 'video',
    src: '/media/uploads/secret-name.mp4', durationInFrames: 90, sourceSize: 1234, width: 1920, height: 1080,
    sourceTimecode: { frameCount: 0, frameRate: { numerator: 30000, denominator: 1001 }, dropFrame: false },
    transcribeError: `cannot read ${HOST_PATH}`,
  }, {
    id: 'graphic-1', name: 'Lower third', kind: 'motion-graphic', src: '', durationInFrames: 60, code: 'secret code',
  }],
  timelines: doc.timelines.map((stored) => ({
    ...stored,
    items: [{ ...stored.items[0]!, kind: 'video', src: '/media/uploads/secret-name.mp4', sourceAssetId: 'video-1', originalFilePath: HOST_PATH }],
  })),
} as ProjectDoc);
const assets = await call('list_assets', { projectId: id });
assert.deepEqual(assets.assets, [
  { id: 'video-1', name: 'holiday.mp4', kind: 'video', durationInFrames: 90, width: 1920, height: 1080, fps: 30000 / 1001, sizeBytes: 1234 },
  { id: 'graphic-1', name: 'Lower third', kind: 'motion-graphic', durationInFrames: 60 },
]);
assert.equal(assets.revision, (await requireProject(id)).revision);
const withMedia = await call('read_timeline', { projectId: id });
assert.equal(withMedia.items[0].resolvedSourceAssetId, 'video-1');
assert(!JSON.stringify(withMedia).includes(HOST_PATH));
const secondAsset = await call('list_assets', { projectId: id, offset: 1, limit: 1 });
assert.deepEqual([ids(secondAsset.assets), secondAsset.nextOffset], [['graphic-1'], null]);
assert.equal((await call('list_assets', { projectId: id, limit: 1 })).nextOffset, 1);

// Newest first, page by page, without the trash and without unreadable entries. Written
// raw, because setStoredEntry() would tidy the index before it is stored.
const stored = (await getStoredEntry('projects')).value as Array<{ id: string }>;
const index = [
  null,
  { id: 'nameless', updatedAt: 9 },
  ...stored.map((project) => ({ ...project, updatedAt: [id, created.projectId, rounded].indexOf(project.id) + 1 })),
  { id: 'trashed', name: 'Trashed', updatedAt: 99, deletedAt: 100 },
  { id: 'purged', name: 'Purged', updatedAt: 98 }, // Deleted for good, but the process died before it left the index.
];
await withAtomicProjectStore((store) => {
  store.writeEntry('projects', index);
  store.writeEntry(DELETED_PROJECTS_KV_KEY, { purged: 97 });
});
const newest = await call('list_projects', { limit: 2 });
assert.deepEqual([ids(newest.projects), newest.nextOffset], [[rounded, created.projectId], 2]);
const oldest = await call('list_projects', { limit: 2, offset: 2 });
assert.deepEqual([ids(oldest.projects), oldest.nextOffset], [[id], null]);
await refused('read_timeline', { projectId: 'trashed' }, 'not_found');

// A key limited to one project sees that one, wherever it is in the list.
const limited = principal(['read', 'create'], created.projectId);
assert.deepEqual(ids((await call('list_projects', { limit: 1 }, limited)).projects), [created.projectId]);
assert.equal((await call('list_projects', { limit: 1 }, limited)).nextOffset, null);
assert.deepEqual((await call('list_projects', {}, principal(['read'], 'trashed'))).projects, []);
await refused('create_project', { name: 'No' }, 'forbidden', limited);
await refused('read_timeline', { projectId: id }, 'forbidden', limited);
await refused('list_assets', { projectId: id }, 'forbidden', limited);

// `occ` and `occ serve` may create projects in one library at the same moment. The
// processes inherit this verify's environment, and with it the throwaway library.
const PROCESSES = 2;
const CREATES_PER_PROCESS = 25;
const script = `
  const { projectOperations } = await import(${JSON.stringify(new URL('./operations/projects.ts', import.meta.url).href)});
  const create = projectOperations.find(({ name }) => name === 'create_project');
  process.stdout.write('ready');
  await new Promise((go) => process.stdin.once('data', go));
  for (let index = 0; index < ${CREATES_PER_PROCESS}; index += 1) await create.run({ name: 'raced' });
  process.exit(0);
`;
const before = (await call('list_projects')).projects.length;
const writers = Array.from({ length: PROCESSES }, () => spawn(
  process.execPath,
  [...process.execArgv, '--input-type=module', '--eval', script],
  { stdio: ['pipe', 'pipe', 'inherit'] },
));
const exits = writers.map((writer) => once(writer, 'exit'));
await Promise.all(writers.map((writer) => once(writer.stdout, 'data')));
for (const writer of writers) writer.stdin.write('go');
for (const exit of exits) assert.deepEqual(await exit, [0, null]);
const { projects } = await call('list_projects');
assert.equal(projects.length, before + PROCESSES * CREATES_PER_PROCESS, 'no created project was lost');
for (const { id: projectId } of projects) await call('read_timeline', { projectId, limit: 1 });

// A command that starts while another process writes for longer than SQLite waits for the lock.
{
  const db = new DatabaseSync(join(runtimeProfile().rootDir, 'project-store-v1.sqlite3'));
  const late = spawn(process.execPath, [...process.execArgv, '--input-type=module', '--eval', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = once(late, 'exit');
  await once(late.stdout, 'data');
  db.exec('BEGIN IMMEDIATE');
  late.stdin.write('go');
  await setTimeout(7000);
  db.exec('COMMIT');
  db.close();
  assert.deepEqual(await exit, [0, null]);
}

console.log('headless projects.verify: ok');
