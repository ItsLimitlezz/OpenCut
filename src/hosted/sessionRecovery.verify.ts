// What an open project makes of answers that are late, lost or never come, and of access that comes back. The
// rules for normal work are in projectSession.verify.ts.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import type { CallOperation } from './headlessClient';
import { TestServer } from './testServer';
import { BrowserWindow, document, memoryDrafts, pass, settle, titled, titleOf } from './testWindow';

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });

const server = new TestServer();
const stored = (id: string) => titleOf(server.projects.get(id)!.doc);
const newProject = () => {
  const id = server.add('Ada', 'Film', document());
  server.projects.get(id)!.roles.set('Bob', 'editor');
  return id;
};
let windows = 0;
const windowOf = (user: string, id: string, storage?: ReturnType<typeof memoryDrafts>, clientId = `window-${windows += 1}`) => (
  new BrowserWindow(server, user, id, clientId, storage).open());

/** Lets `held` decide when a call of this window goes to the server. */
function hold(window: BrowserWindow, held: (name: string, signal?: AbortSignal) => Promise<void> | undefined): void {
  const { session } = window;
  const { call } = session['options'];
  const slow = (async (name: string, args: object, signal?: AbortSignal) => {
    await held(name, signal);
    return call(name, args, signal);
  }) as CallOperation;
  for (const part of [session['options'], session['follower'], session['seat']]) Object.assign(part, { call: slow });
}

// An undo after a save whose answer got lost: the server has the change, so the undo has to go there as well.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  const before = ada.shown;
  ada.line.losesAnswerOf = 'save_project';
  ada.edit('mistake');
  await pass(600);
  assert.equal(stored(id), 'mistake');
  ada.session.update(before);
  await pass(3_000);
  assert.equal(stored(id), 'first');
  assert.deepEqual([ada.session.hasUnsavedChanges, ada.conflict], [false, undefined]);
  ada.session.close();
}

// A connection that is dead without an error, as after a change of the network: the person is told, and the save
// that hangs starts again on the next connection.
for (const hanging of ['save_project', 'claim_writer']) {
  const id = newProject();
  const ada = await windowOf('Ada', id);
  let isDead = true;
  hold(ada, (name, signal) => (isDead && [hanging, 'watch_project'].includes(name)
    ? new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); }) : undefined));
  ada.session.wake();
  ada.edit('waiting');
  await pass(90_000);
  assert.deepEqual(ada.session.getState().notice, { kind: 'offline', unsaved: true });
  isDead = false;
  await pass(35_000);
  assert.equal(stored(id), 'waiting');
  assert.equal(ada.notice, undefined);
  ada.session.close();
}

// A save that takes longer than a lease, because the project is large and the connection slow.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  hold(ada, (name) => (name === 'save_project' ? new Promise((resolve) => { setTimeout(resolve, 150_000); }) : undefined));
  ada.edit('large');
  await pass(151_000);
  assert.equal(stored(id), 'large');
  assert.equal(ada.count('save_project'), 1);
  ada.session.close();
}

// A server whose disk is full says so, and has the changes once there is room again.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.line.refuses = { name: 'save_project', code: 'storage_full' };
  ada.edit('one');
  await pass(5_000);
  ada.edit('two');
  await pass(5_000);
  assert.deepEqual(ada.session.getState(), { canEdit: true, isViewer: false, notice: { kind: 'refused', message: 'This cannot be stored.' }, conflict: null });
  ada.line.refuses = undefined;
  await pass(31_000);
  assert.equal(stored(id), 'two');
  assert.equal(ada.notice, undefined);
  ada.session.close();
}

// The project closes while a save is on its way, and is opened again before that arrives.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  const arrival = Promise.withResolvers<void>();
  hold(ada, (name) => (name === 'save_project' ? arrival.promise : undefined));
  ada.edit('one');
  await pass(600);
  ada.session.close();
  await settle();
  const again = await windowOf('Ada', id, ada.storage, ada.session['options'].clientId);
  assert.equal(titleOf(again.shown), 'one');
  again.edit('two');
  arrival.resolve();
  await pass(2_000);
  assert.equal(again.conflict, undefined, 'the change in between is their own');
  assert.equal(stored(id), 'two');
  again.session.close();
}

// A project that was deleted, for everybody: whoever has it open hears that, and loses nothing.
for (const isEditing of [true, false]) {
  const id = newProject();
  const bob = await windowOf('Bob', id);
  await server.run('Ada', 'update_project', { projectId: id, trashed: true });
  if (isEditing) bob.edit('mine');
  await pass(3_000);
  const { canEdit, notice, conflict } = bob.session.getState();
  assert.equal(canEdit, false);
  assert.deepEqual(conflict, isEditing ? { cause: 'access', isDeleted: true } : null);
  if (isEditing) {
    assert.equal(stored(await bob.session.saveAsCopy('Mine')), 'mine');
    assert.equal(bob.storage.drafts.size, 0);
  } else assert.deepEqual(notice, { kind: 'deleted' });
  bob.session.close();
  await assert.rejects(windowOf('Bob', id));
}

// Access that comes back, after the trash for example: what waited here is saved, without a question.
for (const isLate of [false, true]) {
  const id = newProject();
  const { roles } = server.projects.get(id)!;
  const bob = await windowOf('Bob', id);
  bob.line.isDown = true;
  bob.edit('mine');
  roles.delete('Bob');
  bob.line.isDown = false;
  await pass(3_000);
  assert.equal(bob.conflict, 'access');
  if (isLate) {
    server.projects.get(id)!.doc = titled(document(), 'meanwhile');
    server.notify();
  }
  roles.set('Bob', 'editor');
  await pass(35_000);
  assert.equal(bob.conflict, isLate ? 'changed' : undefined);
  assert.equal(stored(id), isLate ? 'meanwhile' : 'mine');
  bob.session.close();
}

// A viewer becomes an editor while they have the project open. The server ends their connection then.
{
  const id = newProject();
  const { roles } = server.projects.get(id)!;
  roles.set('Bob', 'viewer');
  const bob = await windowOf('Bob', id);
  const shown = bob.shown;
  assert.equal(bob.notice, 'viewer');
  roles.set('Bob', 'editor');
  bob.line.isDown = true;
  bob.session.wake();
  await pass(500);
  bob.line.isDown = false;
  await pass(2_000);
  assert.equal(bob.session.getState().canEdit, true);
  assert.equal(bob.shown, shown, 'the same document is not shown again, because that clears what can be undone');
  bob.session.close();
}

mock.timers.reset();
console.log('sessionRecovery.verify: ok');
