import { contextFor, createTestProject, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { type JsonObject, OPERATOR, type Principal, type Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { versionOperations } from './operations/versions.ts';
import { page } from './schema.ts';
import { applyEdit } from './transaction.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { configureSharedKvBackend, type SharedKvBackend } from '../../src/persist/sharedKv.ts';
import { listVersions as listInEditor, saveVersion as saveInEditor } from '../../src/persist/versionStore.ts';

interface VersionView { id: string; name: string; createdAt: number; automatic: boolean; createdBy?: JsonObject }

const dispatcher = createDispatcher(versionOperations);
const call = (name: string, args: JsonObject, scopes: readonly Scope[] = ['read', 'edit']) => (
  dispatcher.dispatch(name, args, contextFor(principal(scopes)))
);
const save = async (projectId: string, name: string) => (await call('save_version', { projectId, name })).version as VersionView;
const list = async (projectId: string) => (await call('list_versions', { projectId })).versions as VersionView[];
const stored = async (projectId: string) => (await loadOfflineStoredProject(projectId))!;
const storedVersions = async (projectId: string) => (await getStoredEntry(`versions:${projectId}`)).value as JsonObject[];
const move = (projectId: string, expectedRevision: string, startFrame: number) => applyEdit({
  projectId, expectedRevision, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame } }], principal: principal(['edit']),
});

// Save, edit, look at the old cut, bring it back, and undo that again.
{
  const { id, revision } = await createTestProject();
  const version = await save(id, '  First cut ');
  assert.equal(version.name, 'First cut');
  assert.equal(version.automatic, false);
  assert.deepEqual(version.createdBy, { id: principal([]).id, name: 'verify key' });
  assert.equal((await stored(id)).revision, revision, 'saving does not change the project');

  const edited = await move(id, revision, 90);
  const secondEdit = await move(id, edited.revision, 120);
  const read = await call('read_version', { projectId: id, versionId: version.id, limit: 1, offset: 1 });
  assert.deepEqual(read.version, version);
  assert.equal(read.projectId, id);
  assert.deepEqual((read.items as Array<{ id: string; startFrame: number }>).map((item) => [item.id, item.startFrame]), [['item-1', 30]]);
  assert.equal(read.nextOffset, null);
  await refused(call('read_version', { projectId: id, versionId: version.id, timelineId: 'nope' }), 'not_found');

  // A stale restore writes neither the project nor a version.
  const before = [await stored(id), await storedVersions(id)];
  const stale = await refused(call('restore_version', { projectId: id, versionId: version.id, expectedRevision: revision }), 'stale_revision');
  assert.equal(stale.details?.currentRevision, secondEdit.revision);
  assert.deepEqual([await stored(id), await storedVersions(id)], before);

  const restore = { projectId: id, versionId: version.id };
  assert.deepEqual(await call('restore_version', { ...restore, expectedRevision: secondEdit.revision }), {
    ...restore, previousRevision: secondEdit.revision, revision, changed: true,
  });
  assert.equal((await stored(id)).revision, revision);
  assert.equal((await call('restore_version', { ...restore, expectedRevision: revision })).changed, false);

  const [undo, ...older] = await list(id);
  assert.equal(undo!.automatic, true);
  assert.deepEqual(older.at(-1), version);
  await call('restore_version', { projectId: id, versionId: undo!.id, expectedRevision: revision });
  assert.equal((await stored(id)).revision, secondEdit.revision, 'the replaced cut can be restored');
}

// Saving at a named revision refuses when the project has moved on.
{
  const { id, revision } = await createTestProject();
  await call('save_version', { projectId: id, name: 'Current', expectedRevision: revision });
  await move(id, revision, 90);
  const before = await storedVersions(id);
  await refused(call('save_version', { projectId: id, name: 'Late', expectedRevision: revision }), 'stale_revision');
  assert.deepEqual(await storedVersions(id), before);
}

// Versions from other writers: old ids, another document format, unknown fields and entries this build cannot read.
{
  const { id, revision } = await createTestProject();
  const { doc } = await stored(id);
  const foreign = [
    { id: 'v_mabc12_x1y2', name: 'From an old editor', createdAt: 1000, doc: { ...doc, version: 5 }, note: 'kept' },
    { id: 'future', name: 'From a newer build', createdAt: 3000, doc: { version: 99 } },
    { id: 'newest', name: 'Merged in later', createdAt: 2000, automatic: true, doc },
    'damaged',
    null,
  ];
  await setStoredEntry(`versions:${id}`, foreign);
  assert.deepEqual(await list(id), [
    { id: 'newest', name: 'Merged in later', createdAt: 2000, automatic: true },
    { id: 'v_mabc12_x1y2', name: 'From an old editor', createdAt: 1000, automatic: false },
  ]);
  const firstPage = await call('list_versions', { projectId: id, limit: 1 });
  assert.equal((firstPage.versions as VersionView[])[0]!.id, 'newest');
  assert.equal(firstPage.nextOffset, 1);
  await refused(call('read_version', { projectId: id, versionId: 'future' }), 'not_found');

  await save(id, 'Mine');
  assert.deepEqual((await storedVersions(id)).slice(1), foreign, 'saving leaves every other entry as it was');
  const { revision: moved } = await move(id, revision, 90);
  await call('restore_version', { projectId: id, versionId: 'v_mabc12_x1y2', expectedRevision: moved });
  assert.equal((await stored(id)).revision, revision);
  assert.deepEqual((await storedVersions(id)).slice(-foreign.length), foreign, 'so does restoring');
}

// The limit on automatic versions never removes a named one or one this build cannot read,
// and the editor's own version store reads and keeps what this API saved.
{
  const { id, revision } = await createTestProject();
  const named = await save(id, 'Keep me');
  const { doc } = await stored(id);
  const automatic = Array.from({ length: 30 }, (_, index) => (
    { id: `v_auto_${index}`, name: 'Automatic', createdAt: named.createdAt + 30 - index, automatic: true, doc }
  ));
  const future = { id: 'future', name: 'From a newer build', createdAt: 1, automatic: true, doc: { version: 99 } };
  await setStoredEntry(`versions:${id}`, [...automatic, future, ...await storedVersions(id)]);
  const { revision: moved } = await move(id, revision, 90);
  await call('restore_version', { projectId: id, versionId: named.id, expectedRevision: moved });
  const versions = await list(id);
  assert.equal(versions.filter((version) => version.automatic).length, 30);
  assert.deepEqual(versions.at(-1), named);
  const [kept, last] = (await storedVersions(id)).slice(-2);
  assert.deepEqual(kept, future);
  assert.equal(last!.id, named.id);

  configureSharedKvBackend({
    get: async (key: string) => (await getStoredEntry(key)).value,
    set: setStoredEntry,
  } as unknown as SharedKvBackend);
  await saveInEditor(id, 'From the editor', doc);
  assert.equal((await listInEditor(id)).some((version) => version.id === named.id), true);
  assert.deepEqual((await list(id)).find((version) => version.id === named.id), named);
  assert.equal((await list(id))[0]!.name, 'From the editor');
}

// Saves that arrive together are all kept, also when another process makes them.
{
  const { id } = await createTestProject();
  const modules = ['dispatch', 'contract', 'operations/versions'].map((name) => import.meta.resolve(`./${name}.ts`));
  const script = `
    const [{ createDispatcher }, { OPERATOR }, { versionOperations }] = await Promise.all(${JSON.stringify(modules)}.map((url) => import(url)));
    const { dispatch } = createDispatcher(versionOperations);
    const context = { principal: OPERATOR, signal: new AbortController().signal };
    await dispatch('read_version', { projectId: '${id}', versionId: 'none' }, context).catch(() => undefined); // Opens the library.
    process.stdout.write('ready');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    for (let index = 0; index < 20; index += 1) await dispatch('save_version', { projectId: '${id}', name: 'Theirs' }, context);
    process.exit(0);
  `;
  const other = spawn(process.execPath, [...process.execArgv, '--input-type=module', '--eval', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = once(other, 'exit');
  // An early exit fails here instead of waiting for output that never comes.
  assert.equal(await Promise.race([once(other.stdout, 'data').then(() => 'ready'), exit]), 'ready');
  other.stdin.write('go');
  let ours = 0;
  while (other.exitCode === null) {
    if (ours < 80) await Promise.all([save(id, 'Ours'), save(id, 'Ours')]).then(() => { ours += 2; });
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.deepEqual(await exit, [0, null]);
  const names = (await list(id)).map((version) => version.name);
  assert.deepEqual([names.filter((name) => name === 'Theirs').length, names.length], [20, ours + 20]);
}

// A project has room for 100 named versions, or for 32 MB of them. Automatic ones do not count.
{
  const { id } = await createTestProject();
  const { doc } = await stored(id);
  const entry = (index: number, more = {}) => ({ id: `v_${index}`, name: `Cut ${index}`, createdAt: index, doc, ...more });
  const automatic = Array.from({ length: 30 }, (_, index) => entry(1000 + index, { automatic: true }));
  await setStoredEntry(`versions:${id}`, [...automatic, ...Array.from({ length: 99 }, (_, index) => entry(index))]);
  const { id: versionId } = await save(id, 'The last one');
  const full = await storedVersions(id);
  await refused(call('save_version', { projectId: id, name: 'One too many' }), 'conflict', /100 saved versions.* delete_version/);
  assert.deepEqual(await storedVersions(id), full);
  assert.deepEqual(await call('delete_version', { projectId: id, versionId }), { projectId: id, versionId, deleted: true });
  assert.deepEqual(await storedVersions(id), full.slice(1));
  await save(id, 'There is room again');

  const note = 'x'.repeat(32 * 1024 * 1024);
  await setStoredEntry(`versions:${id}`, [entry(1, { note })]);
  await refused(call('save_version', { projectId: id, name: 'Too large' }), 'conflict');
  await setStoredEntry(`versions:${id}`, [entry(1, { note, automatic: true })]);
  await save(id, 'Fits');
}

// However large a project is, one named version and the cut from before the last edit fit. Small automatic versions stay beside it.
{
  const { id } = await createTestProject();
  const { doc } = await stored(id);
  const [timeline] = doc.timelines;
  const [first, ...others] = timeline!.items;
  const items = [{ ...first!, props: { text: 'Title', note: 'x'.repeat(33 * 1024 * 1024) } }, ...others];
  await setStoredEntry(`project:${id}`, { ...doc, timelines: [{ ...timeline!, items }] });
  await setStoredEntry(`versions:${id}`, ['v_1', 'v_2'].map((version) => ({ id: version, name: 'Small', createdAt: 1, automatic: true, doc })));
  const only = await save(id, 'The only one');
  await refused(call('save_version', { projectId: id, name: 'A second one' }), 'conflict', /fewer if it is large/);
  await move(id, (await stored(id)).revision, 90);
  const kept = async () => (await list(id)).map((version) => [version.name, version.automatic]);
  const expected = [['Before a remote edit', true], [only.name, false], ['Small', true], ['Small', true]];
  assert.deepEqual(await kept(), expected);
  const [previous] = await list(id);
  await move(id, (await stored(id)).revision, 120);
  assert.deepEqual(await kept(), expected, 'two that large do not fit');
  assert.notEqual((await list(id))[0]!.id, previous!.id);
}

// A key that saves the cut, edits it and deletes what it saved does not take the old cut with it.
{
  const { id, revision } = await createTestProject();
  const own = await save(id, 'Own');
  await move(id, revision, 90);
  await call('delete_version', { projectId: id, versionId: own.id });
  const [before, ...rest] = await list(id);
  assert.deepEqual([before!.automatic, rest], [true, []]);
  await call('restore_version', { projectId: id, versionId: before!.id, expectedRevision: (await stored(id)).revision });
  assert.equal((await stored(id)).revision, revision);
}

// A key deletes only what it saved itself: the rest is what a person falls back on after its bad edits.
{
  const { id, revision } = await createTestProject();
  const own = await save(id, 'Own');
  await move(id, revision, 90);
  await move(id, (await stored(id)).revision, 120);
  const { doc } = await stored(id);
  const unreadable = { id: 'future', name: 'From a newer build', createdAt: 1, doc: { version: 99 } };
  await setStoredEntry(`versions:${id}`, [...await storedVersions(id), { id: 'editor', name: 'By a person', createdAt: 2, doc }, unreadable]);
  const automatic = (await list(id)).find((version) => version.automatic)!;
  const remove = (versionId: string, caller: Principal = principal(['edit'])) => (
    dispatcher.dispatch('delete_version', { projectId: id, versionId }, contextFor(caller))
  );
  const before = await storedVersions(id);
  await refused(remove(own.id, { ...principal(['edit']), id: '00000000-0000-4000-8000-000000000002' }), 'forbidden');
  await refused(remove(own.id, principal(['read', 'propose'])), 'forbidden');
  for (const versionId of [automatic.id, 'editor']) await refused(remove(versionId), 'forbidden', /did not save this version/);
  for (const versionId of ['future', 'missing']) await refused(remove(versionId, OPERATOR), 'not_found');
  assert.deepEqual(await storedVersions(id), before);
  await remove(own.id);
  for (const versionId of [automatic.id, 'editor']) await remove(versionId, OPERATOR);
  const gone = [own.id, automatic.id, 'editor'];
  assert.deepEqual(await storedVersions(id), before.filter((version) => !gone.includes(version.id as string)));
}

// A page takes no more than it needs: converting every stored version is slow on a large project.
{
  const taken: number[] = [];
  const endless = (function* () { for (let index = 0; ; index += 1) { taken.push(index); yield index; } })();
  assert.deepEqual(page(endless, { offset: 1, limit: 2 }), { entries: [1, 2], nextOffset: 3 });
  assert.deepEqual(taken, [0, 1, 2, 3]);
}

// Another project's versions, a missing one, blank names and missing scopes are refused.
{
  const { id, revision } = await createTestProject();
  const other = await createTestProject('Other');
  const foreign = await save(other.id, 'Not yours');
  assert.deepEqual(await list(id), []);
  await refused(call('read_version', { projectId: id, versionId: foreign.id }), 'not_found');
  await refused(call('restore_version', { projectId: id, versionId: foreign.id, expectedRevision: revision }), 'not_found');
  await refused(call('save_version', { projectId: id, name: '  ' }), 'invalid_request');
  await refused(call('restore_version', { projectId: id, versionId: foreign.id }), 'invalid_request');
  await refused(call('save_version', { projectId: id, name: 'x' }, ['read']), 'forbidden');
  await refused(call('restore_version', { projectId: id, versionId: foreign.id, expectedRevision: revision }, ['read']), 'forbidden');
}
console.log('headless versions.verify: ok');
