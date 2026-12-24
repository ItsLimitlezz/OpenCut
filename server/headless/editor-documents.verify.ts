// What a save of the web editor may bring into a project, what it does to the history, and how long the
// service is busy with a large project.
import { contextFor, createTestProject, principal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EditorOperations } from '../../shared/hosted-editor.ts';
import { uploadNamesIn } from '../../shared/upload-refs.ts';
import { revisionOf } from '../../src/agent/external-edit-session.ts';
import type { MediaAsset, ProjectDoc, TimelineItem } from '../../src/editor/types.ts';
import { commitOfflineStoredProject, loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { claimOfflineProjectOwnership } from '../external-agent/project-edit-ownership.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { registerProductAssetRoot } from '../product-assets.ts';
import { ROLE_SCOPES } from '../web/contract.ts';
import { API_PREFIX, ApiError, type Principal, SCOPES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { newParts } from './document-parts.ts';
import { createHeadlessApi } from './http.ts';
import { issueMachineKey } from './machine-keys.ts';
import { editorOperations, setMediaCheck } from './operations/editor.ts';
import { versionOperations } from './operations/versions.ts';
import { applyEdit } from './transaction.ts';

const dispatcher = createDispatcher([...editorOperations, ...versionOperations]);
const memberOf = (projectId?: string): Principal => (
  { id: 'user:mia', name: 'Mia', scopes: projectId ? ROLE_SCOPES.editor : ['create'], projectId });
const run = (caller: Principal, name: string, args: object) => dispatcher.dispatch(name, args, contextFor(caller));

/** A window that has the project and saves whatever it is given. */
async function openWindow(projectId: string, caller = memberOf(projectId), takeover = false) {
  const opened = await run(caller, 'open_project', { projectId }) as unknown as { doc: ProjectDoc; revision: string };
  let { doc, revision } = opened;
  const { epoch } = await run(caller, 'claim_writer', { projectId, clientId: 'window', expectedRevision: revision, takeover });
  return {
    get doc() { return doc; },
    get revision() { return revision; },
    async save(next: ProjectDoc): Promise<string> {
      const saved = await run(caller, 'save_project', { projectId, clientId: 'window', epoch, expectedRevision: revision, doc: next });
      [doc, revision] = [next, saved.revision as string];
      return revision;
    },
  };
}
const withItem = (doc: ProjectDoc, item: object): ProjectDoc => ({
  ...doc, timelines: doc.timelines.map((timeline) => ({ ...timeline, items: [...timeline.items, item as TimelineItem] })),
});
const withAsset = (doc: ProjectDoc, asset: object): ProjectDoc => ({ ...doc, assets: [...doc.assets, asset as MediaAsset] });
const clip = (id: string, src: string, extra: object = {}) => (
  { id, track: 'track_v1', kind: 'video', name: id, src, startFrame: 900, durationInFrames: 30, ...extra });
const asset = (id: string, src: string, extra: object = {}) => ({ id, name: id, kind: 'video', src, durationInFrames: 30, ...extra });
const docOf = async (projectId: string) => (await loadOfflineStoredProject(projectId))!.doc;

// Until the web listener says how to check media, nobody can store a document.
{
  const { id } = await createTestProject('No check');
  const page = await openWindow(id);
  await refused(page.save(withAsset(page.doc, asset('a', '/media/uploads/a.mp4'))), 'unavailable');
  await refused(run(memberOf(), 'import_project_document', { name: 'x', doc: page.doc }), 'unavailable');
}

const checked: Array<{ readonly user: object; readonly part: any }> = [];
setMediaCheck(async (user, part) => {
  checked.push({ user, part });
  const [name] = [...uploadNamesIn(part)].filter((upload) => upload.startsWith('secret'));
  if (name) throw new ApiError('forbidden', `The project uses media that none of your projects has: ${name}.`, { media: [name] });
});

// Only new parts are checked, with what is needed to understand them.
{
  const { id } = await createTestProject('Media');
  await setStoredEntry(`project:${id}`, withAsset(await docOf(id), asset('old', '/media/uploads/secret-old.mp4', { originalFilePath: '/home/op/old.mp4' })));
  const page = await openWindow(id);
  await page.save(withItem(page.doc, clip('new', '/media/uploads/mine.mp4')));
  assert.deepEqual(checked.splice(0).map(({ user, part }) => [user, part.timelines[0].items.map((item: { id: string }) => item.id), part.assets]), [
    [{ id: 'mia', login: 'Mia', name: 'Mia', isAdmin: false }, ['new'], undefined],
  ]);
  const before = await getStoredEntry(`project:${id}`);
  const refusal = await refused(page.save(withItem(page.doc, clip('stolen', '/media/uploads/secret-other.mp4'))), 'forbidden', /secret-other/);
  assert.deepEqual(refusal.details, { media: ['secret-other.mp4'] });
  assert.deepEqual(await getStoredEntry(`project:${id}`), before, 'nothing is stored');
  await run({ ...memberOf(), scopes: SCOPES }, 'import_project_document', { name: 'By an admin', doc: page.doc }).catch(() => undefined);
  assert.equal((checked.at(-1)!.user as { isAdmin: boolean }).isAdmin, true);

  // Files of the server are no media. The bundled ones are, and so is anything that the editor itself can add.
  for (const [src, field] of [['/etc/passwd', 'src'], ['file:///etc/passwd', 'src'], ['C:\\Users\\a.mp4', 'src'], ['\\\\nas\\a.mp4', 'src'],
    ['/media/uploads/../../etc/passwd', 'src'], ['/media/uploads/%2e%2e%2fsecret', 'src'], [' /etc/passwd', 'src']] as const) {
    const error = await refused(page.save(withItem(page.doc, clip('bad', src))), 'edit_rejected', /^bad uses a file on the server.*Upload/);
    assert.equal(error.details?.field, field);
  }
  await refused(page.save({ ...page.doc, fxDefs: { lut: { id: 'lut', cube: '/etc/look.cube' } } } as unknown as ProjectDoc), 'edit_rejected');
  mkdirSync(join(TEST_ROOT, 'product/luts'), { recursive: true });
  writeFileSync(join(TEST_ROOT, 'product/luts/look.cube'), 'LUT');
  registerProductAssetRoot(join(TEST_ROOT, 'product'));
  const code = 'export default ({ url }) => <Img src={url} style={{ backgroundImage: "url(https://example.com/a.png)" }} />';
  let next = page.doc;
  for (const [index, src] of ['/luts/look.cube', 'https://example.com/a.mp4', 'data:image/png;base64,AAAA', '/media/uploads/50%25 (1).mp4?v=2'].entries()) {
    next = withItem(next, clip(`fine-${index}`, src));
  }
  next = withItem(next, { ...clip('graphic', ''), src: undefined, kind: 'motion-graphic', code, props: { url: 'https://example.com/a.png' } });
  const saved = await page.save(next);
  assert.equal(saved, (await loadOfflineStoredProject(id))!.revision);

  // Where a file lies on the server is only taken from the project itself.
  await page.save(withAsset(withAsset(page.doc, asset('path', '/media/uploads/p.mp4', { originalFilePath: '/home/op/private.mp4' })),
    asset('copy', '/media/uploads/c.mp4', { originalFilePath: '/home/op/old.mp4' })));
  const paths = (await docOf(id)).assets.map(({ id: name, originalFilePath }) => [name, originalFilePath]);
  assert.deepEqual(paths, [['old', '/home/op/old.mp4'], ['path', undefined], ['copy', '/home/op/old.mp4']]);

  // A member may bring a project, but not somebody's media with it.
  const { projectId, revision } = await run(memberOf(), 'import_project_document', { name: ' Copy ', doc: { ...page.doc, assets: [] } }) as { projectId: string; revision: string };
  assert.equal((await loadOfflineStoredProject(projectId))!.revision, revision);
  const [first] = (await getStoredEntry('projects')).value as Array<{ id: string; name: string }>;
  assert.deepEqual([first!.id, first!.name], [projectId, 'Copy']);
  await refused(run(memberOf(), 'import_project_document', { name: 'Copy', doc: page.doc }), 'forbidden');
  await refused(run(memberOf(), 'import_project_document', { name: 'Copy', doc: { hello: 1 } }), 'invalid_request');
  await refused(run(memberOf(id), 'import_project_document', { name: 'Copy', doc: page.doc }), 'forbidden');
}

// Comparing: order, removed entries and settings of their own do not make old parts look new.
{
  const before = { a: 1, list: [{ id: 'x', src: '1' }, { id: 'y', src: '2', props: { deep: [1, 2] } }], tags: ['a', 'b'] };
  assert.equal(newParts(before, structuredClone(before)), undefined);
  assert.equal(newParts(before, { ...before, list: [...before.list].reverse() }), undefined);
  assert.equal(newParts(before, { a: 1, list: [], tags: ['a'] }), undefined);
  assert.deepEqual(newParts(before, { ...before, list: [{ id: 'y', src: '2', props: { deep: [1, 3] } }] }), { a: 1, list: [{ id: 'y', src: '2', props: { deep: [3] } }] });
  assert.deepEqual(newParts(before, { ...before, list: { id: 'x' } }), { a: 1, list: { id: 'x' } });
}

// Where somebody was, for each person.
{
  const { id } = await createTestProject('View');
  const other: Principal = { ...memberOf(id), id: 'user:ole', scopes: ROLE_SCOPES.viewer };
  const viewOf = async (caller: Principal) => (await run(caller, 'open_project', { projectId: id })).view;
  await run(other, 'save_editor_view', { projectId: id, timelineId: 'tl', frame: 12 });
  await run(memberOf(id), 'save_editor_view', { projectId: id, timelineId: 'tl', frame: 7, zoom: 1.5 });
  assert.deepEqual(await viewOf(other), { timelineId: 'tl', frame: 12 });
  assert.deepEqual(await viewOf(memberOf(id)), { timelineId: 'tl', frame: 7, zoom: 1.5 });
}

// Saves follow each other quickly. The history keeps what was there before, and older versions stay.
{
  const { id, revision } = await createTestProject('History');
  const steps = [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }];
  await applyEdit({ projectId: id, expectedRevision: revision, steps, principal: principal(['edit']) });
  const versions = async () => (await run(memberOf(id), 'list_versions', { projectId: id })).versions as Array<{ id: string; name: string }>;
  const [agentVersion] = await versions();
  const page = await openWindow(id);
  const byAgent = page.revision;
  const take = (name: string) => page.save({ ...page.doc, timelines: page.doc.timelines.map((timeline) => ({ ...timeline, name })) });
  for (let index = 0; index < 8; index += 1) await take(`Take ${index}`);
  const versionDoc = async (versionId: string) => (await run(memberOf(id), 'read_version_document', { projectId: id, versionId })).doc as ProjectDoc;
  const [ofAgent, ...older] = await versions();
  assert.deepEqual(older, [agentVersion], 'one is enough for saves that follow each other');
  assert.equal(revisionOf(await versionDoc(ofAgent!.id)), byAgent, 'it has what the agent left');
  // The next person starts from what the first one left, so that stays as well.
  const next = await openWindow(id, { ...memberOf(id), id: 'user:ole' }, true);
  for (const name of ['Other', 'Another']) await next.save({ ...next.doc, timelines: next.doc.timelines.map((timeline) => ({ ...timeline, name })) });
  const [ofMia, ...rest] = await versions();
  assert.deepEqual(rest, [ofAgent, agentVersion]);
  assert.equal(revisionOf(await versionDoc(ofMia!.id)), page.revision);
  const read = await run(memberOf(id), 'read_version_document', { projectId: id, versionId: agentVersion!.id });
  assert.equal(revisionOf(read.doc as ProjectDoc), revision);
  await refused(run(memberOf(id), 'read_version_document', { projectId: id, versionId: 'nope' }), 'not_found');

  // Each of these commits alone, to see what the interval does.
  const { id: timed } = await createTestProject('Interval');
  const claimed = await claimOfflineProjectOwnership(timed, 'timed');
  assert(claimed.status === 'claimed');
  const commit = async (name: string, automaticVersionEveryMs?: number) => {
    const current = (await loadOfflineStoredProject(timed))!;
    const doc = { ...current.doc, timelines: current.doc.timelines.map((timeline) => ({ ...timeline, name })) };
    const { automaticVersionCreated } = await commitOfflineStoredProject({
      projectId: timed, expectedRevision: current.revision, doc, ownership: claimed.claim, canCommit: () => true, automaticVersionEveryMs,
    });
    return automaticVersionCreated;
  };
  assert.deepEqual([await commit('1', 60_000), await commit('2', 60_000), await commit('3')], [true, false, true]);
  await sleep(30);
  assert.deepEqual([await commit('4', 20), await commit('5', 60_000)], [true, false]);
  assert.equal(((await getStoredEntry(`versions:${timed}`)).value as unknown[]).length, 3);
}

// A whole project may be larger than any other request, but only from the web editor.
{
  const api = createHeadlessApi();
  const server = createServer((req, res) => { void api.handle(req, res); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { token } = await issueMachineKey({ name: 'key', scopes: SCOPES });
  const send = async (name: string, size: number) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${API_PREFIX}/${name}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x'.repeat(size) }),
  })).status;
  assert.deepEqual([await send('save_project', 2 * 1024 * 1024), await send('save_project', 10)], [413, 404]);
  server.closeAllConnections();
  server.close();
}

// The revision of a stored project never changes with the code, or every open window would see a conflict.
{
  const doc = { version: 3, b: [undefined, { z: 1, a: { 10: 'x', 9: 'y', b: undefined } }, null], a: 'ü"\\', assets: [] } as unknown as ProjectDoc;
  assert.equal(revisionOf(doc), 'v3-aae67a0d');
}

// Several thousand clips, and the words of a long recording.
{
  const { id } = await createTestProject('Large', 6000);
  const base = await docOf(id);
  await setStoredEntry(`project:${id}`, withAsset(base, asset('talk', '/media/uploads/talk.mp4', {
    transcript: { words: Array.from({ length: 60_000 }, (_, index) => ({ text: `word${index}`, startMs: index * 300, endMs: index * 300 + 250 })) },
  })));
  const delay = monitorEventLoopDelay({ resolution: 5 });
  const timed = async <Result>(what: string, work: () => Promise<Result>): Promise<Result> => {
    delay.reset();
    delay.enable();
    const started = performance.now();
    const result = await work();
    const took = performance.now() - started;
    await sleep(10); // The monitor counts a delay once it is over.
    delay.disable();
    const blocked = delay.max / 1e6;
    console.log(`  ${what}: ${Math.round(took)} ms, others wait ${Math.round(blocked)} ms at most`);
    assert(blocked < took / 2, `${what} keeps the service from answering others`);
    return result;
  };
  const caller = memberOf(id);
  const opened = await timed('open', () => run(caller, 'open_project', { projectId: id })) as unknown as { doc: ProjectDoc; revision: string };
  const size = JSON.stringify(opened.doc).length;
  console.log(`  ${opened.doc.timelines[0]!.items.length} clips, ${(size / 1e6).toFixed(1)} MB`);
  const args = { projectId: id, clientId: 'window' };
  const lease = await timed('claim', () => run(caller, 'claim_writer', { ...args, expectedRevision: opened.revision })) as unknown as EditorOperations['claim_writer'][1];
  let { doc, revision } = opened;
  for (const what of ['first save', 'second save', 'third save']) {
    const [timeline] = doc.timelines;
    doc = { ...doc, timelines: [{ ...timeline!, items: timeline!.items.map((item, index) => (index === 3000 ? { ...item, name: what } : item)) }] };
    revision = (await timed(what, () => run(caller, 'save_project', { ...args, epoch: lease.epoch, expectedRevision: revision, doc }))).revision as string;
  }
  assert.equal((await docOf(id)).timelines[0]!.items[3000]!.name, 'third save');
}

console.log('headless editor documents verify: ok');
