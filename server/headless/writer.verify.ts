// Who may save a project from the web editor: the lease, what it protects against and what others see of it.
import { contextFor, createTestProject, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { EditorOperations } from '../../shared/hosted-editor.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { projectEditOwnershipKey } from '../external-agent/project-edit-ownership.ts';
import { deleteStoredEntry, getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { ROLE_SCOPES } from '../web/contract.ts';
import { type JsonObject, OPERATOR, type Principal, SCOPES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { setMediaCheck } from './operations/editor.ts';
import { OPERATIONS } from './registry.ts';

const dispatcher = createDispatcher(OPERATIONS);
const ann: Principal = { id: 'user:ann', name: 'Ann', scopes: SCOPES };
const ben: Principal = { id: 'user:ben', name: 'Ben', scopes: SCOPES };
const agent = principal(['read', 'edit']);
setMediaCheck(async () => undefined);

const run = (caller: Principal, name: string, args: JsonObject, signal?: AbortSignal) => dispatcher.dispatch(name, args, contextFor(caller, signal));
/** Calls an operation of the editor as one window. */
function windowOf(caller: Principal, clientId: string, projectId: string) {
  const call = async <Name extends keyof EditorOperations>(name: Name, args: JsonObject = {}) => (
    await run(caller, name, { projectId, ...args }) as unknown as EditorOperations[Name][1]);
  return {
    open: async () => {
      const opened = await call('open_project');
      return { ...opened, doc: opened.doc as ProjectDoc };
    },
    claim: (expectedRevision: string, takeover?: boolean) => call('claim_writer', { clientId, expectedRevision, ...(takeover ? { takeover } : {}) }),
    renew: (epoch: number) => call('renew_writer', { clientId, epoch }),
    release: (epoch: number) => call('release_writer', { clientId, epoch }),
    save: (epoch: number, expectedRevision: string, doc: ProjectDoc) => call('save_project', { clientId, epoch, expectedRevision, doc }),
  };
}
const renamed = (doc: ProjectDoc, name: string): ProjectDoc => ({
  ...doc, timelines: doc.timelines.map((timeline) => ({ ...timeline, items: timeline.items.map((item, index) => (index ? item : { ...item, name })) })),
});
const firstName = (doc: ProjectDoc) => doc.timelines[0]!.items[0]!.name;
const move = (expectedRevision: string, projectId: string, args: JsonObject = {}) => run(agent, 'apply_edit', {
  projectId, expectedRevision, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }], ...args,
});
const storedRow = async (projectId: string) => (await getStoredEntry(projectEditOwnershipKey(projectId))).value as JsonObject;
/** As if the machine had slept for longer than the lease. */
const expire = (projectId: string) => withAtomicProjectStore((store) => {
  const key = projectEditOwnershipKey(projectId);
  store.writeEntry(key, { ...store.readEntry(key).value as object, leaseExpiresAt: Date.now() - 1 });
});

// One window saves, another waits, takes over, and the first can never save again.
{
  const { id, revision } = await createTestProject('Lease');
  const desk = windowOf(ann, 'desk', id);
  const couch = windowOf(ann, 'couch', id);
  const other = windowOf(ben, 'desk', id);
  const opened = await desk.open();
  assert.deepEqual([opened.revision, opened.name, opened.role, opened.writer, opened.view], [revision, 'Lease', 'owner', null, null]);

  const lease = await desk.claim(revision);
  assert.deepEqual([lease.projectId, lease.clientId], [id, 'desk']);
  assert(lease.expiresAt > Date.now() + 80_000);
  const { revision: second } = await desk.save(lease.epoch, revision, renamed(opened.doc, 'From the desk'));
  const seen = await couch.open();
  assert.equal(firstName(seen.doc), 'From the desk');
  assert.equal(seen.revision, second, 'the page works with the same revisions as the server');
  assert.deepEqual(seen.writer, { name: 'Ann', isYou: true, clientId: 'desk' });
  assert.deepEqual((await other.open()).writer, { name: 'Ann', isYou: false, clientId: 'desk' });

  const active = await refused(couch.claim(second), 'writer_active', /You are editing.*takeover/);
  assert.deepEqual(active.details, { writer: { name: 'Ann', isYou: true, clientId: 'desk' } });
  await refused(other.claim(second), 'writer_active', /^Ann is editing/);
  await refused(other.save(lease.epoch, second, opened.doc), 'writer_lost'); // The same id of a window does not help somebody else.
  await refused(couch.claim(revision, true), 'stale_revision');
  assert.equal((await desk.renew(lease.epoch)).epoch, lease.epoch, 'a refused claim takes nothing away');

  const taken = await couch.claim(second, true);
  assert(taken.epoch > lease.epoch);
  await refused(desk.save(lease.epoch, second, opened.doc), 'writer_lost');
  await refused(desk.renew(lease.epoch), 'writer_lost');
  assert.deepEqual(await desk.release(lease.epoch), { released: false });
  await couch.save(taken.epoch, second, renamed(opened.doc, 'From the couch'));

  // After a reload the window has its id and not its epoch. It gets a new one, and the old one is over.
  const { revision: third } = await couch.open();
  const again = await couch.claim(third);
  await refused(couch.save(taken.epoch, third, opened.doc), 'writer_lost');
  await refused(couch.renew(taken.epoch), 'writer_lost');
  assert.deepEqual(await couch.release(taken.epoch), { released: false });
  assert.deepEqual(await couch.release(again.epoch), { released: true });
  await refused(couch.renew(again.epoch), 'writer_lost');
  await refused(couch.save(again.epoch, third, opened.doc), 'writer_lost');
  assert.equal((await desk.open()).writer, null);
  assert.equal(firstName((await desk.open()).doc), 'From the couch');
}

// A save that is sent again, one from an old revision, and one that is no project.
{
  const { id, revision } = await createTestProject('Saves');
  const desk = windowOf(ann, 'desk', id);
  const { doc } = await desk.open();
  const { epoch } = await desk.claim(revision);
  const mine = renamed(doc, 'Mine');
  const saved = await desk.save(epoch, revision, mine);
  const before = await getStoredEntry('projects');
  assert.deepEqual(await desk.save(epoch, revision, mine), saved, 'the answer got lost, so the page sends it again');
  assert.deepEqual(await getStoredEntry('projects'), before);
  const stale = await refused(desk.save(epoch, revision, renamed(doc, 'Older')), 'stale_revision');
  assert.equal(stale.details?.currentRevision, saved.revision);
  await refused(desk.save(epoch, saved.revision, { version: 1 } as unknown as ProjectDoc), 'invalid_request', /cannot read/);
  await refused(desk.save(epoch, saved.revision, { ...doc, version: 9999 } as unknown as ProjectDoc), 'invalid_request', /cannot read/);
  assert.equal(firstName((await desk.open()).doc), 'Mine');
  // What the server remembers of the last save does not decide, only what is stored.
  await setStoredEntry(`project:${id}`, renamed(doc, 'Written without a lease'));
  await refused(desk.save(epoch, saved.revision, renamed(doc, 'Over it')), 'stale_revision');
}

// After a long sleep the lease comes back, unless somebody else has edited since.
{
  const { id, revision } = await createTestProject('Sleep');
  const desk = windowOf(ann, 'desk', id);
  const { epoch } = await desk.claim(revision);
  await expire(id);
  const { doc } = await desk.open();
  await refused(desk.save(epoch, revision, renamed(doc, 'Late')), 'writer_lost');
  await desk.renew(epoch);
  const { revision: next } = await desk.save(epoch, revision, renamed(doc, 'In time'));
  await expire(id);
  await move(next, id);
  await refused(desk.renew(epoch), 'writer_lost');
}

// Two windows and an agent at the same revision: exactly one of them gets it.
for (let round = 0; round < 5; round += 1) {
  const { id, revision } = await createTestProject('Race');
  const save = async (caller: Principal) => {
    const desk = windowOf(caller, 'desk', id);
    const { doc } = await desk.open();
    const { epoch } = await desk.claim(revision);
    return desk.save(epoch, revision, renamed(doc, caller.name));
  };
  const results = await Promise.allSettled([save(ann), save(ben), move(revision, id)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1, JSON.stringify(results));
  for (const result of results) {
    if (result.status === 'rejected') assert.match(result.reason.code, /^(?:writer_active|stale_revision|project_busy)$/);
  }
}

// An agent learns who has the project, and may take it when told to. The person's changes are refused then.
{
  const { id, revision } = await createTestProject('Agent');
  const desk = windowOf(ann, 'desk', id);
  const { doc } = await desk.open();
  const { epoch } = await desk.claim(revision);
  const busy = await refused(move(revision, id), 'project_busy', /^Ann is editing this project in the web editor\..* takeover: true/);
  assert.deepEqual(busy.details, { writer: { name: 'Ann' } });
  await refused(run(agent, 'draft', { projectId: id }), 'not_found');
  const { versionId } = { versionId: ((await run(agent, 'save_version', { projectId: id, name: 'v' })).version as { id: string }).id };
  const restore = await refused(run(OPERATOR, 'restore_version', { projectId: id, versionId, expectedRevision: revision }).then(async (result) => {
    // The same document changes nothing, so only a different one needs the lease.
    assert.equal(result.changed, false);
    const { revision: next } = await desk.save(epoch, revision, renamed(doc, 'Other'));
    return run(OPERATOR, 'restore_version', { projectId: id, versionId, expectedRevision: next });
  }), 'project_busy', /^Ann is editing/);
  assert.doesNotMatch(restore.message, /takeover/, 'it has no such argument');

  const { revision: current } = await desk.open();
  const edited = await move(current, id, { takeover: true });
  assert.equal(edited.changed, true);
  await refused(desk.save(epoch, current, renamed(doc, 'Lost')), 'writer_lost');
  await refused(desk.claim(current), 'stale_revision');
}

// Another process has the same library. Whoever is first wins there as well.
{
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createInterface } from 'node:readline';
    const { applyEdit } = await import(${JSON.stringify(new URL('./transaction.ts', import.meta.url).href)});
    console.log('ready');
    for await (const line of createInterface({ input: process.stdin })) {
      const { projectId, expectedRevision } = JSON.parse(line);
      await applyEdit({
        projectId, expectedRevision, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }],
        principal: { id: 'other', name: 'other', scopes: ['edit'] },
      }).then(() => console.log('applied'), (error) => console.log(error.code));
    }
  `], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, NODE_OPTIONS: '--import tsx' } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => (await lines.next()).value as string;
  assert.equal(await next(), 'ready');
  const editThere = (projectId: string, expectedRevision: string) => {
    child.stdin.write(`${JSON.stringify({ projectId, expectedRevision })}\n`);
    return next();
  };

  const { id, revision } = await createTestProject('Elsewhere');
  const desk = windowOf(ann, 'desk', id);
  const { doc } = await desk.open();
  const { epoch } = await desk.claim(revision);
  assert.equal(await editThere(id, revision), 'project_busy');
  await desk.release(epoch);
  const watched = run(ben, 'watch_project', { projectId: id, afterRevision: revision, waitMs: 20_000 });
  assert.equal(await editThere(id, revision), 'applied');
  assert.notEqual((await watched).revision, revision, 'others in this process hear of it');
  await refused(desk.claim(revision), 'stale_revision');

  for (let round = 0; round < 4; round += 1) {
    const race = await createTestProject('Race with another process');
    const here = windowOf(ann, 'desk', race.id);
    const [there, saved] = await Promise.all([
      sleep(round * 10).then(() => editThere(race.id, race.revision)),
      here.claim(race.revision)
        .then((lease) => here.save(lease.epoch, race.revision, renamed(doc, 'Here')))
        .then(() => 'saved', (error: { code: string }) => error.code),
    ]);
    assert.equal([there === 'applied', saved === 'saved'].filter(Boolean).length, 1, `${there}, ${saved}`);
  }
  child.stdin.end();
  await once(child, 'exit');
}

// Watching: a change, a new writer, one who leaves or vanishes, the end of the wait and a closed connection.
{
  const { id, revision } = await createTestProject('Watch');
  const desk = windowOf(ann, 'desk', id);
  const { doc } = await desk.open();
  const watch = (args: JsonObject, signal?: AbortSignal) => run(ben, 'watch_project', { projectId: id, afterRevision: revision, waitMs: 20_000, ...args }, signal);
  const quick = async (work: Promise<JsonObject>) => {
    const started = Date.now();
    const result = await work;
    assert(Date.now() - started < 10_000, 'it does not wait until the end');
    return result;
  };
  assert.deepEqual(await watch({ waitMs: 0 }), { revision, writer: null, writerEpoch: 0 });

  const arrives = quick(watch({ writerEpoch: 0 }));
  const { epoch } = await desk.claim(revision);
  assert.deepEqual(await arrives, { revision, writer: { name: 'Ann', isYou: false, clientId: 'desk' }, writerEpoch: epoch });
  const changes = quick(watch({ writerEpoch: epoch }));
  const saved = await desk.save(epoch, revision, renamed(doc, 'Changed'));
  assert.equal((await changes).revision, saved.revision);
  const leaves = quick(watch({ afterRevision: saved.revision, writerEpoch: epoch }));
  await desk.release(epoch);
  assert.deepEqual(await leaves, { revision: saved.revision, writer: null, writerEpoch: 0 });
  const { epoch: next } = await desk.claim(saved.revision);
  const vanishes = quick(watch({ afterRevision: saved.revision, writerEpoch: next }));
  await expire(id);
  assert.equal((await vanishes).writer, null);

  const closed = new AbortController();
  const waits = quick(watch({ afterRevision: saved.revision }, closed.signal));
  closed.abort();
  assert.equal((await waits).revision, saved.revision);
  // Undoing brings back an old revision, also for somebody who has the newer one.
  const { epoch: last } = await desk.claim(saved.revision);
  await desk.save(last, saved.revision, doc);
  assert.equal((await watch({ afterRevision: saved.revision })).revision, revision);

  // A lease from before an update may name a revision that this version computes in another way.
  await withAtomicProjectStore((store) => {
    const key = projectEditOwnershipKey(id);
    store.writeEntry(key, { ...store.readEntry(key).value as object, baseRevision: 'v1-old' });
  });
  assert.equal((await watch({ waitMs: 500 })).revision, revision);
}

// In the trash a project cannot be edited, and comes back as it was. Deleted for good, it is gone.
{
  const { id, revision } = await createTestProject('Trash');
  const member: Principal = { ...ben, scopes: ROLE_SCOPES.editor, projectId: id };
  const viewer: Principal = { ...ben, scopes: ROLE_SCOPES.viewer, projectId: id };
  const desk = windowOf(member, 'desk', id);
  const { doc, role } = await desk.open();
  assert.equal(role, 'editor');
  const { epoch } = await desk.claim(revision);
  await run(member, 'update_project', { projectId: id, name: ' New name ', description: 'About', trashed: true });
  await refused(desk.open(), 'not_found');
  await refused(desk.save(epoch, revision, renamed(doc, 'Trash')), 'not_found');
  await refused(desk.claim(revision), 'not_found');
  await refused(run(member, 'watch_project', { projectId: id, afterRevision: revision, waitMs: 0 }), 'not_found');
  await run(member, 'update_project', { projectId: id, trashed: false });
  const [listed] = (await run(OPERATOR, 'list_projects', {})).projects as Array<{ id: string; name: string; description: string }>;
  assert.deepEqual([listed!.id, listed!.name, listed!.description], [id, 'New name', 'About'], 'it is the newest again');
  assert.equal((await desk.open()).revision, revision);

  const other = await createTestProject('Not theirs');
  await refused(run(member, 'update_project', { projectId: other.id, trashed: true }), 'forbidden');
  for (const name of ['claim_writer', 'update_project']) {
    await refused(run(viewer, name, { projectId: id, ...(name === 'claim_writer' ? { clientId: 'desk', expectedRevision: revision } : {}) }), 'forbidden');
  }
  await deleteStoredEntry(`project:${id}`);
  await refused(run(member, 'update_project', { projectId: id, trashed: false }), 'not_found');
  await refused(desk.renew(epoch), 'not_found');
}

// Only the web editor sees and calls these. The operator's token and keys do not.
{
  const { id } = await createTestProject('Audience');
  for (const caller of [OPERATOR, agent]) {
    await refused(run(caller, 'open_project', { projectId: id }), 'not_found', /Unknown operation/);
    assert(!dispatcher.visibleTo(caller).some(({ audience }) => audience));
  }
  assert(!dispatcher.visibleTo(ann).some(({ audience }) => audience), 'nor does an agent that a person connects');
}

// When the thread for documents dies, whoever waits hears of it, and the next call gets a new one.
{
  const { id, revision } = await createTestProject('Crash');
  const desk = windowOf(ann, 'desk', id);
  const { postMessage } = Worker.prototype;
  Worker.prototype.postMessage = function (this: Worker, ...message) {
    postMessage.apply(this, message);
    void this.terminate();
  };
  const { error } = console;
  console.error = () => undefined;
  await refused(desk.claim(revision), 'internal');
  console.error = error;
  Worker.prototype.postMessage = postMessage;
  assert.equal((await desk.open()).revision, revision);
  assert.equal((await storedRow(id))?.epoch, undefined);
}

console.log('headless writer verify: ok');
