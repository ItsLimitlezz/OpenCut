// A project is deleted for good, as people see it through the web listener: who may, what goes and what stays,
// what somebody hears who still has it open, and what the next start makes of a deletion that was cut off.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { mock } from 'node:test';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { MEDIA_CLEANUP_PATH, TRASH_PATH } from '../../shared/hosted-editor.ts';
import { EXPORT_MEDIA } from '../plugins/export-plan.ts';
import { type AgentRun, agentRuns } from '../headless/agent-run-record.ts';
import { storeArtifact } from '../headless/artifacts.ts';
import { API_PREFIX, OPERATOR } from '../headless/contract.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { jobStore } from '../headless/job-record.ts';
import { replaceAttemptRunner } from '../headless/jobs.ts';
import { setMediaCheck } from '../headless/operations/editor.ts';
import { createProposal } from '../headless/proposals.ts';
import { rememberPurged } from '../headless/purged-media.ts';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry, purgeStoredProject, setStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { assertReadableMedia, recordMedia } from './media-access.ts';
import { mediaRoutes } from './media-routes.ts';
import { handleWebProjectStore } from './project-store.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.now() + 2 * DAY; // So that every file of this verify is two days old.
mock.timers.enable({ apis: ['Date'], now });
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const accounts = new TestAccounts();
const [admin, olga, eddie, stranger] = [accounts.add('admin', true), accounts.add('olga'), accounts.add('eddie'), accounts.add('stranger')];
setMediaCheck((user, part) => assertReadableMedia(accounts, user, part));
process.env.CC_REMOTION_BUNDLE = 'prebuilt';
let deaf = false;
replaceAttemptRunner(({ signal }) => new Promise((resolve) => {
  signal.addEventListener('abort', () => { if (!deaf) resolve({ exit: 'SIGKILL' }); });
}));

const api = createHeadlessApi();
await api.start();
const server = await createWebServer({
  api, accounts, sessionToken, handleLogin: async () => false, handleProjectStore: handleWebProjectStore, mediaRoutes, origin: ORIGIN, distDir: DIST,
});
await once(server.listen(0, '127.0.0.1'), 'listening');
const call = webClient((server.address() as AddressInfo).port);
const operation = (token: string, name: string, body: object) => call(`${API_PREFIX}/${name}`, { token, body });
const purge = (token: string, projectId: unknown) => call(TRASH_PATH, { token, body: { projectId } });

mkdirSync(uploadDir(), { recursive: true });
const put = (name: string) => { writeFileSync(join(uploadDir(), name), name); return name; };
const has = (name: string) => existsSync(join(uploadDir(), name));
const src = (name: string) => `/media/uploads/${name}`;
const folderOf = (kind: string, projectId: string) => join(runtimeProfile().rootDir, 'headless', kind, projectId);
const kindsOf = (projectId: string) => readdirSync(join(runtimeProfile().rootDir, 'headless'), { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(folderOf(entry.name, projectId))).map(({ name }) => name).sort();
const uses = async (projectId: string, ...names: string[]) => {
  const { value } = await getStoredEntry(`project:${projectId}`);
  const [timeline] = (value as ProjectDoc).timelines;
  const items = names.map((name, index) => ({
    id: `clip-${index}`, track: 'track_v1', kind: 'video', name, startFrame: index * 30, durationInFrames: 30, src: src(name),
  }));
  await setStoredEntry(`project:${projectId}`, { ...(value as object), timelines: [{ ...timeline, items: [...timeline!.items, ...items] }] });
};

const exported = async (projectId: string) => {
  const sourcePath = join(TEST_ROOT, 'render.mp4');
  writeFileSync(sourcePath, 'rendered');
  await storeArtifact({ projectId, jobId: randomUUID(), revision: 'any', sourcePath, name: 'Final.mp4', media: EXPORT_MEDIA.h264 });
};

const { id, revision } = await createTestProject('Old film');
const { id: otherId } = await createTestProject('Other film');
for (const [who, role] of [['olga', 'owner'], ['eddie', 'editor']] as const) accounts.roles.set(`id-${who} ${id}`, role);
accounts.roles.set('id-stranger other', 'owner');
const [own, shared, copied, waiting, old] = ['own.mp4', 'shared.mp4', 'copied.mp4', 'waiting.mp4', 'old.mp4'].map(put) as [string, string, string, string, string];
put('of-nobody.mp4');
await uses(id, own, shared, copied);
await uses(otherId, shared);
await recordMedia(id, waiting);
await setStoredEntry(`versions:${id}`, [{ id: 'v1', createdAt: 1, doc: { src: src(old) } }]);
const opened = await operation(eddie, 'open_project', { projectId: id });
assert.equal(opened.status, 200);

// The media of everybody is up to the admins.
for (const [token, status] of [[undefined, 401], [eddie, 403], [olga, 403], [admin, 200]] as const) {
  assert.equal((await call(MEDIA_CLEANUP_PATH, { token })).status, status);
  assert.equal((await call(MEDIA_CLEANUP_PATH, { token, body: { names: [] } })).status, status);
}
assert.deepEqual((await call(MEDIA_CLEANUP_PATH, { token: admin })).json.files.map(({ name }: { name: string }) => name), ['of-nobody.mp4']);
assert.equal((await call(MEDIA_CLEANUP_PATH, { token: admin, body: { names: 'of-nobody.mp4' } })).status, 400);
assert.deepEqual((await call(MEDIA_CLEANUP_PATH, { token: admin, body: { names: ['of-nobody.mp4', own] } })).json, { deleted: 1, bytes: 13, kept: 1, failed: 0 });
assert(!has('of-nobody.mp4') && has(own));

// Work that is under way in the project: an export, a run that waits, a proposal, an upload, a finished export.
const exporting = (await operation(eddie, 'start_export', { projectId: id, expectedRevision: opened.json.result.revision, codec: 'h264' })).json.result.job;
await operation(eddie, 'create_upload', { projectId: id, fileName: 'half.mp4', sizeBytes: 10 });
await createProposal({ projectId: id, expectedRevision: opened.json.result.revision, summary: 'Move it', principal: OPERATOR, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 900 } }] });
const runId = randomUUID();
await agentRuns.write({
  id: runId, projectId: id, createdAt: 1, status: 'paused', createdBy: OPERATOR, request: { prompt: 'Cut it' }, provider: 'openai', model: 'fake', revision,
  policy: { edits: 'ask', export: 'deny', paid: 'ask', upload: 'ask' }, budget: { maxRequests: 9, maxTokens: 9 }, imageChars: 0,
  usage: { requests: 1, inputTokens: 1, outputTokens: 1, costUsd: null } as AgentRun['usage'], continuations: [], steps: [],
});
for (const projectId of [id, otherId]) await exported(projectId);
await setStoredEntry(`web-own:${id}:id-eddie:chat`, [{ text: 'Hello' }]);
for (const kind of ['agent-runs', 'artifacts', 'job-inputs', 'jobs', 'proposals', 'uploads']) assert(kindsOf(id).includes(kind), kind);

// From the trash only, and only by an owner or an admin.
assert.equal((await purge(olga, id)).status, 409);
assert.equal((await operation(eddie, 'update_project', { projectId: id, trashed: true })).status, 200);
const listed = async (token: string) => (await call(TRASH_PATH, { token })).json.projects.map(({ name, mayPurge }: { name: string; mayPurge: boolean }) => [name, mayPurge]);
assert.deepEqual(await listed(olga), [['Old film', true]]);
assert.deepEqual(await listed(eddie), [['Old film', false]]);
assert.deepEqual(await listed(stranger), []);
assert.deepEqual(await listed(admin), [['Old film', true]]);
for (const [token, projectId, status] of [[eddie, id, 403], [stranger, id, 403], [undefined, id, 401], [admin, 'nothing', 404], [admin, 5, 400]] as const) {
  assert.equal((await purge(token!, projectId)).status, status);
}
// Whoever has it open hears it now already.
assert.deepEqual((await operation(eddie, 'open_project', { projectId: id })).json.error.details, { deleted: true });

// While an export does not stop, the project stays whole.
deaf = true;
{
  const refused = await purge(olga, id);
  assert.deepEqual([refused.status, refused.json.code], [503, 'unavailable']);
  assert.match(refused.json.error, /nothing was deleted/);
  assert.equal((await getStoredEntry(`project:${id}`)).found, true);
  assert(existsSync(folderOf('artifacts', id)));
}
server.close();
await api.close();
deaf = false;

// The next service takes the export up again, which was cancelled already.
const next = createHeadlessApi();
await next.start();
const again = await createWebServer({
  api: next, accounts, sessionToken, handleLogin: async () => false, handleProjectStore: handleWebProjectStore, mediaRoutes, origin: ORIGIN, distDir: DIST,
});
await once(again.listen(0, '127.0.0.1'), 'listening');
const ask = webClient((again.address() as AddressInfo).port);
const post = (token: string, name: string, body: object) => ask(`${API_PREFIX}/${name}`, { token, body });
assert.equal((await ask(TRASH_PATH, { token: olga, body: { projectId: id } })).status, 200);
for (const key of [`project:${id}`, `versions:${id}`, `web-own:${id}:id-eddie:chat`]) assert.equal((await getStoredEntry(key)).found, false, key);
assert.deepEqual(kindsOf(id), []);
assert.equal(await jobStore.read(id, exporting.id), null);
assert.deepEqual(kindsOf(otherId), ['artifacts']);
assert.deepEqual([...accounts.roles.keys()], ['id-stranger other']);
assert.equal((await ask(TRASH_PATH, { token: admin, body: { projectId: id } })).status, 404);

// A window that still has it hears what happened, shows its media, and can keep its changes as a copy.
assert.deepEqual((await post(eddie, 'open_project', { projectId: id })).json.error, { code: 'not_found', message: `Project ${id} was deleted for good.`, details: { deleted: true } });
assert.equal((await post(stranger, 'open_project', { projectId: id })).json.error.code, 'forbidden');
for (const name of [own, shared, copied, waiting, old]) assert(has(name), name);
assert.equal((await ask(src(copied), { token: eddie })).status, 200);
assert.equal((await ask(src(copied), { token: stranger })).status, 404);
const { doc } = opened.json.result as { doc: ProjectDoc };
const changed = { ...doc, timelines: [{ ...doc.timelines[0]!, items: doc.timelines[0]!.items.filter(({ name }) => name !== own) }] };
assert.equal((await post(stranger, 'import_project_document', { name: 'Stolen', doc: changed })).status, 403);
const copy = await post(eddie, 'import_project_document', { name: 'My copy', doc: changed });
assert.equal(copy.status, 200, copy.text);
assert.deepEqual((await ask(MEDIA_CLEANUP_PATH, { token: admin })).json.files, [], 'nobody can delete them on this day');
again.close();
await next.close();

// A day later its media goes, except what others or the copy use.
mock.timers.setTime(now + DAY + 1000);
{
  const service = createHeadlessApi();
  await service.start();
  await service.close();
}
assert.deepEqual([own, waiting, old, shared, copied].map(has), [false, false, false, true, true]);
assert.deepEqual((await getStoredEntry('purged-media:v1')).value, {});

// Cut off right after the decision: the next start finishes it.
{
  const { id: half } = await createTestProject('Half gone');
  await uses(half, put('half.mp4'));
  await exported(half);
  await purgeStoredProject(half, (store) => rememberPurged(store, half, { at: Date.now(), names: ['half.mp4'], people: [] }));
  assert.deepEqual(kindsOf(half), ['artifacts']);
  for (const [time, isThere] of [[now + DAY + 2000, true], [now + 2 * DAY + 5000, false]] as const) {
    mock.timers.setTime(time);
    const service = createHeadlessApi();
    await service.start();
    await service.close();
    assert.deepEqual(kindsOf(half), []);
    assert.equal(has('half.mp4'), isThere);
  }
}
// And cut off before it, all is as it was.
{
  const { id: whole } = await createTestProject('Whole');
  await assert.rejects(purgeStoredProject(whole, () => { throw new Error('the power is gone'); }), /power/);
  assert.equal((await getStoredEntry(`project:${whole}`)).found, true);
}
console.log('trash.verify: ok');
process.exit(0);
