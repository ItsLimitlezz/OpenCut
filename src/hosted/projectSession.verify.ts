// The rules of an open project on a server: nothing is lost, nothing is overwritten, and one person edits.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { revisionOf } from '../agent/external-edit-session';
import { TestServer } from './testServer';
import { after, BrowserWindow, document, memoryDrafts, pass, settle, titled, titleOf } from './testWindow';

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });

const server = new TestServer();
const stored = (id: string) => titleOf(server.projects.get(id)!.doc);
const newProject = (...editors: string[]) => {
  const id = server.add('Ada', 'Film', document());
  for (const name of editors) server.projects.get(id)!.roles.set(name, 'editor');
  return id;
};
let windows = 0;
const windowOf = (user: string, id: string, storage?: ReturnType<typeof memoryDrafts>) => {
  windows += 1;
  return new BrowserWindow(server, user, id, `window-${windows}`, storage).open();
};

// Changes are saved together, in order, and each onto the one before.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  assert.equal(ada.session.getState().canEdit, true);
  ada.edit('a');
  ada.edit('ab');
  await pass(250);
  assert.equal([...ada.storage.drafts.values()][0]?.doc, ada.shown, 'a change is in this browser before the server has it');
  assert.equal(ada.count('save_project'), 0);
  await pass(500);
  assert.equal(stored(id), 'ab');
  assert.equal(ada.count('save_project'), 1);
  assert.equal(ada.storage.drafts.size, 0);
  assert.equal(ada.session.hasUnsavedChanges, false);
  ada.edit('abc');
  assert.equal(await ada.session.flush(5_000), true);
  assert.equal(stored(id), 'abc');
  assert.equal(ada.count('claim_writer'), 1, 'one lease lasts for many saves');
  // Clicking on clips and opening another timeline is no change.
  const saves = ada.count('save_project');
  ada.session.update({ ...ada.shown, activeTimelineId: 'tl_2' });
  await pass(5_000);
  assert.equal(ada.count('save_project'), saves);
  ada.session.close();
}

// The server got a save, but its answer was lost: that is no conflict, and what came after follows.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.line.losesAnswerOf = 'save_project';
  ada.edit('sent');
  await pass(600);
  assert.equal(stored(id), 'sent');
  assert.equal(ada.session.hasUnsavedChanges, true);
  ada.edit('sent and more');
  await pass(3_000);
  assert.equal(stored(id), 'sent and more');
  assert.equal(ada.conflict, undefined);
  assert.equal(ada.session.hasUnsavedChanges, false);
  ada.session.close();
}

// Without a connection the changes stay here, and go to the server by themselves once it is back.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.line.isDown = true;
  ada.edit('offline');
  await pass(10_000);
  assert.deepEqual(ada.session.getState(), { canEdit: true, isViewer: false, notice: { kind: 'offline', unsaved: true }, conflict: null });
  assert.equal([...ada.storage.drafts.values()].length, 1);
  assert.equal(await after(2_000, ada.session.flush(1_000)), false);
  assert.equal(ada.session.isKept, true);
  ada.line.isDown = false;
  ada.session.wake();
  await pass(1_000);
  assert.equal(stored(id), 'offline');
  assert.equal(ada.notice, undefined);
  ada.session.close();
}

// Two people changed the project: the one who comes second decides, and nothing is overwritten.
for (const choice of ['copy', 'server'] as const) {
  const id = newProject('Bob');
  const projects = server.projects.size;
  const ada = await windowOf('Ada', id);
  ada.line.isDown = true;
  ada.edit('from Ada');
  await pass(10_000);
  const bob = await windowOf('Bob', id);
  bob.edit('from Bob');
  await pass(1_000);
  bob.session.close();
  ada.line.isDown = false;
  ada.session.wake();
  await pass(5_000);
  assert.equal(stored(id), 'from Bob');
  assert.equal(ada.conflict, 'changed');
  assert.equal(ada.session.getState().canEdit, false);
  assert.equal(server.projects.size, projects, 'a copy is never made without asking');
  assert.equal(ada.storage.drafts.size, 1);
  ada.session.hideConflict();
  assert.equal(ada.notice, 'undecided');
  if (choice === 'copy') {
    const copy = await ada.session.saveAsCopy('Mine');
    assert.equal(stored(copy), 'from Ada');
  } else {
    const dropped = ada.shown;
    await ada.session.useServerVersion();
    assert.equal(titleOf(ada.shown), 'from Bob');
    // The editor may tell of the dropped document once more before it draws the new one.
    ada.session.update(dropped);
    await pass(2_000);
    assert.equal(ada.session.getState().canEdit, true);
  }
  await pass(2_000);
  assert.equal(ada.notice, undefined, 'the lost connection is history');
  assert.equal(stored(id), 'from Bob');
  assert.equal(ada.storage.drafts.size, 0);
  ada.session.close();
}

// While one person edits the others watch, and can take over.
{
  const id = newProject('Bob');
  const [ada, bob] = [await windowOf('Ada', id), await windowOf('Bob', id)];
  ada.edit('from Ada');
  await pass(1_000);
  assert.equal(titleOf(bob.shown), 'from Ada', 'a window without changes follows');
  assert.deepEqual(bob.session.getState().notice, { kind: 'writer', writer: { name: 'Ada', isYou: false, clientId: ada.session['options'].clientId } });
  bob.edit('must not count');
  await pass(2_000);
  assert.equal(stored(id), 'from Ada');
  await bob.session.takeOver();
  assert.equal(bob.session.getState().canEdit, true);
  // A change that Ada made in the same moment, and that arrives after the news, does not get lost.
  await settle();
  assert.equal(ada.notice, 'writer');
  ada.session.update(titled(ada.shown, 'Ada again'));
  await pass(2_000);
  assert.equal(ada.conflict, 'writer');
  bob.edit('from Bob');
  await pass(1_000);
  assert.equal(stored(id), 'from Bob');
  assert.equal(ada.conflict, 'changed');
  assert.equal(titleOf([...ada.storage.drafts.values()][0]!.doc), 'Ada again');
  ada.session.close();
  bob.session.close();
}

// Whoever only looks after a change gives the project back after a minute, and gets it again unasked.
{
  const id = newProject('Bob');
  const [ada, bob] = [await windowOf('Ada', id), await windowOf('Bob', id)];
  ada.edit('one');
  await pass(100_000);
  assert.equal(ada.count('release_writer'), 1);
  assert.equal(bob.session.getState().canEdit, true);
  ada.edit('two');
  await pass(1_000);
  assert.equal(stored(id), 'two');
  assert.equal(bob.session.getState().canEdit, false);
  // Leaving gives it back at once.
  ada.session.close();
  await pass(500);
  assert.equal(bob.session.getState().canEdit, true);
  bob.session.close();
}

// A machine that slept longer than its lease goes on if nobody was there, and asks if somebody was.
for (const visitor of [false, true]) {
  const id = newProject('Bob');
  const ada = await windowOf('Ada', id);
  ada.edit('before');
  await pass(1_000);
  ada.line.isDown = true;
  mock.timers.setTime(Date.now() + 3_600_000);
  if (visitor) {
    const bob = await windowOf('Bob', id);
    bob.edit('meanwhile');
    await pass(1_000);
    bob.session.close();
    await pass(250);
  }
  ada.edit('after');
  ada.line.isDown = false;
  ada.session.wake();
  await pass(3_000);
  assert.equal(stored(id), visitor ? 'meanwhile' : 'after');
  assert.equal(ada.conflict, visitor ? 'changed' : undefined);
  ada.session.close();
}

// A window without changes that slept does the same, but has nothing to ask.
{
  const id = newProject('Bob');
  const ada = await windowOf('Ada', id);
  ada.edit('before');
  await pass(1_000);
  ada.line.isDown = true;
  mock.timers.setTime(Date.now() + 3_600_000);
  const bob = await windowOf('Bob', id);
  bob.edit('meanwhile');
  await pass(1_000);
  bob.session.close();
  ada.line.isDown = false;
  ada.session.wake();
  await pass(3_000);
  assert.equal(titleOf(ada.shown), 'meanwhile');
  assert.equal(ada.session.getState().canEdit, true);
  ada.session.close();
}

// A server that restarted knows no lease any more, and somebody else may have used that.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.edit('before');
  await pass(1_000);
  const project = server.projects.get(id)!;
  project.writer = undefined;
  project.doc = titled(project.doc, 'elsewhere');
  server.notify();
  await pass(1_000);
  assert.equal(titleOf(ada.shown), 'elsewhere');
  // Taking over right after a save that this window has not heard of brings that save along.
  project.doc = titled(project.doc, 'a moment ago');
  await ada.session.takeOver();
  assert.equal(titleOf(ada.shown), 'a moment ago');
  assert.equal(ada.session.getState().canEdit, true);
  ada.session.close();
}

// Somebody who came by without changing anything is no reason to keep changes waiting.
{
  const id = newProject('Bob');
  const ada = await windowOf('Ada', id);
  ada.line.isDown = true;
  ada.edit('offline');
  await pass(1_000);
  const bob = await windowOf('Bob', id);
  await bob.session.takeOver();
  ada.line.isDown = false;
  ada.session.wake();
  await pass(1_000);
  assert.equal(ada.conflict, 'writer');
  assert.equal(stored(id), 'first');
  bob.session.close();
  await pass(2_000);
  assert.equal(ada.conflict, undefined);
  assert.equal(stored(id), 'offline');
  ada.session.close();
}

// Access that ends and comes back, with another role.
{
  const id = newProject('Bob');
  const bob = await windowOf('Bob', id);
  const { roles } = server.projects.get(id)!;
  roles.delete('Bob');
  server.notify();
  await pass(1_000);
  assert.deepEqual(bob.session.getState(), { canEdit: false, isViewer: false, notice: { kind: 'no-access' }, conflict: null });
  roles.set('Bob', 'viewer');
  await pass(31_000);
  assert.equal(bob.notice, 'viewer');
  bob.session.close();
}

// A lost answer is still recognised when somebody else has taken the project since, but not changed it.
{
  const id = newProject('Bob');
  const ada = await windowOf('Ada', id);
  ada.line.losesAnswerOf = 'save_project';
  ada.edit('sent');
  await pass(600);
  ada.line.isDown = true;
  const bob = await windowOf('Bob', id);
  await bob.session.takeOver();
  ada.line.isDown = false;
  ada.session.wake();
  await pass(3_000);
  assert.equal(ada.conflict, undefined);
  assert.equal(ada.session.hasUnsavedChanges, false);
  assert.equal(ada.notice, 'writer');
  ada.session.close();
  bob.session.close();
}

// A viewer changes nothing, follows what others do and keeps their own place.
{
  const id = newProject();
  server.projects.get(id)!.roles.set('Eve', 'viewer');
  const [ada, eve] = [await windowOf('Ada', id), await windowOf('Eve', id)];
  assert.equal(eve.notice, 'viewer');
  eve.session.update(titled(eve.shown, 'must not count'));
  eve.session.readView = () => ({ frame: 42, zoom: 2 });
  eve.session.update({ ...eve.shown, activeTimelineId: 'tl_2' });
  await pass(4_000);
  assert.equal(stored(id), 'first');
  assert.deepEqual(server.projects.get(id)!.views.get('Eve')?.frame, 42);
  ada.edit('news');
  await pass(1_000);
  assert.equal(titleOf(eve.shown), 'news');
  assert(!eve.calls.some((name) => ['claim_writer', 'save_project', 'import_project_document'].includes(name)));
  ada.session.close();
  eve.session.close();
  // Another machine opens the timeline where she was.
  const { doc, view } = await (await windowOf('Eve', id)).session.open();
  assert.equal(doc.activeTimelineId, server.projects.get(id)!.views.get('Eve')!.timelineId);
  assert.equal(view?.zoom, 2);
}

// A login that ends stops the saves but loses nothing. After the next login, the changes go on their way.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.line.isLoggedOut = true;
  ada.edit('late');
  await pass(2_000);
  assert.deepEqual(ada.session.getState(), { canEdit: false, isViewer: false, notice: { kind: 'logged-out', unsaved: true }, conflict: null });
  assert.equal(ada.session.isKept, true);
  ada.session.close();
  const again = await windowOf('Ada', id, ada.storage);
  assert.equal(titleOf(again.shown), 'late');
  await pass(1_000);
  assert.equal(stored(id), 'late');
  assert.equal(again.storage.drafts.size, 0);
  again.session.close();
}

// A window that crashed while it had the lease: the next one goes on with its changes without a question.
{
  const id = newProject();
  const crashed = await windowOf('Ada', id);
  crashed.edit('one');
  await pass(1_000);
  crashed.line.isDown = true;
  crashed.edit('two');
  await pass(1_000);
  const next = await windowOf('Ada', id, crashed.storage);
  await pass(1_000);
  assert.equal(next.conflict, undefined);
  assert.equal(stored(id), 'two');
  crashed.session.close();
  next.session.close();
}

// A crash right after a save: the server has it, so there is nothing to decide.
{
  const id = newProject();
  const { doc } = server.projects.get(id)!;
  const saved = titled(doc, 'saved');
  const storage = memoryDrafts();
  const draft = { projectId: id, clientId: 'crashed', name: 'Film', savedAt: 1 };
  await storage.store.put({ ...draft, doc: saved, baseRevision: revisionOf(doc), sentRevisions: [revisionOf(saved)] });
  server.projects.get(id)!.doc = saved;
  const ada = await windowOf('Ada', id, storage);
  assert.equal(ada.session.hasUnsavedChanges, false);
  assert.equal(storage.drafts.size, 0);
  ada.session.close();
  // With more changes after that save they are kept, and saved onto it.
  await storage.store.put({ ...draft, doc: titled(doc, 'more'), baseRevision: revisionOf(doc), sentRevisions: [revisionOf(saved)] });
  const next = await windowOf('Ada', id, storage);
  assert.equal(next.conflict, undefined);
  await pass(1_000);
  assert.equal(stored(id), 'more');
  next.session.close();
  // Somebody else's work in between asks.
  await storage.store.put({ ...draft, doc: titled(doc, 'old'), baseRevision: revisionOf(doc), sentRevisions: [] });
  const last = await windowOf('Ada', id, storage);
  assert.equal(last.conflict, 'changed');
  assert.equal(titleOf(last.shown), 'old');
  last.session.close();
  await pass(1_000);
  assert.equal(stored(id), 'more');
  assert.equal(storage.drafts.size, 1);
}

// Rights that end while there are changes, and a project that is gone, still leave a way to keep them.
for (const how of ['viewer', 'gone', 'gone before'] as const) {
  const id = newProject('Bob');
  let bob = await windowOf('Bob', id);
  if (how === 'gone before') {
    bob.line.isDown = true;
    bob.edit('mine');
    await pass(1_000);
    bob.session.close();
  }
  if (how === 'viewer') server.projects.get(id)!.roles.set('Bob', 'viewer');
  else server.projects.get(id)!.roles.delete('Bob');
  if (how === 'gone before') bob = await windowOf('Bob', id, bob.storage);
  else bob.edit('mine');
  await pass(1_000);
  assert.equal(bob.conflict, 'access', how);
  assert.equal(stored(id), 'first');
  assert.equal(stored(await bob.session.saveAsCopy('Mine')), 'mine');
  assert.equal(bob.storage.drafts.size, 0);
  if (how !== 'viewer') assert.equal(bob.notice, 'no-access');
  bob.session.close();
}

// What the server refuses is said, stays here, and does not come again and again.
{
  const id = newProject();
  const ada = await windowOf('Ada', id);
  ada.line.refuses = { name: 'save_project', code: 'invalid_arguments' };
  assert.equal(await ada.session.commit(titled(ada.shown, 'by an agent')), false);
  assert.equal(ada.count('save_project'), 1);
  ada.line.refuses = undefined;
  await pass(1_000);
  assert.equal(stored(id), 'first', 'a refused edit of an agent is not tried again behind its back');
  assert.equal(ada.session.hasUnsavedChanges, false);
  ada.line.refuses = { name: 'save_project', code: 'invalid_arguments' };
  ada.edit('bad');
  await pass(20_000);
  assert.deepEqual(ada.session.getState().notice, { kind: 'refused', message: 'This cannot be stored.' });
  assert.equal(ada.session.isKept, true);
  assert.equal(ada.count('save_project'), 2);
  ada.line.refuses = undefined;
  assert.equal(await ada.session.commit(titled(ada.shown, 'good')), true);
  assert.equal(stored(id), 'good');
  ada.session.close();
}

// A document that arrives while the editor still loads is handed over when it listens.
{
  const id = newProject('Bob');
  const session = new BrowserWindow(server, 'Bob', id, 'loading').session;
  session['feed'].clear();
  const { doc: opened } = await session.open();
  const ada = await windowOf('Ada', id);
  ada.edit('early');
  await pass(1_000);
  ada.session.close();
  await pass(500);
  session.update(opened);
  let shown = opened;
  session.onDocument((doc) => { shown = doc; });
  await pass(2_000);
  assert.equal(titleOf(shown), 'early');
  assert.equal(stored(id), 'early', 'the older document that the editor still showed is no change');
  session.close();
}

mock.timers.reset();
console.log('projectSession.verify: ok');
