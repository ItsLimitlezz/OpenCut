import { contextFor, createTestProject, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiError } from './contract.ts';
import { executeOfflineTool } from '../external-agent/offline-executor.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { OfflineExternalEditRuntime } from '../external-agent/offline-runtime.ts';
import {
  claimOfflineProjectOwnership, projectEditOwnershipKey, releaseProjectEditOwnership,
} from '../external-agent/project-edit-ownership.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { applyEdit, draftEdit, releaseInterruptedEdits, replaceDocument, type EditInput } from './transaction.ts';

const caller = contextFor(principal(['edit'])).principal;
const move = (itemId: string, startFrame: number) => ({ tool: 'move_item', args: { itemId, startFrame } });
const stored = async (id: string) => (await loadOfflineStoredProject(id))!;
const versionCount = async (id: string) => ((await getStoredEntry(`versions:${id}`)).value as unknown[] | undefined)?.length ?? 0;

// A current edit commits once, reports the stored revision, and can be undone.
{
  const { id, revision } = await createTestProject();
  const result = await applyEdit({ projectId: id, expectedRevision: revision, steps: [move('item-1', 90)], principal: caller });
  assert.equal(result.changed, true);
  assert.equal(result.previousRevision, revision);
  assert.equal(result.revision, (await stored(id)).revision);
  assert.equal((await stored(id)).doc.timelines[0]!.items.find((item) => item.id === 'item-1')!.startFrame, 90);
  assert.equal(result.changes.length, 1);
  assert.equal(await versionCount(id), 1, 'the previous cut is kept as a version');

  // The same revision again is stale: nothing is written and the reply says what is current.
  const before = await stored(id);
  const error = await refused(applyEdit({ projectId: id, expectedRevision: revision, steps: [move('item-0', 300)], principal: caller }), 'stale_revision');
  assert.deepEqual(error.details, { expectedRevision: revision, currentRevision: before.revision });
  assert.deepEqual(await stored(id), before);
  assert.equal(await versionCount(id), 1);
}

// A change that lands while the draft is open wins, even though the two would merge.
{
  const { id, revision } = await createTestProject();
  const input: EditInput = {
    projectId: id,
    expectedRevision: revision,
    steps: [move('item-1', 90)],
    principal: caller,
    executeTool: async (...call) => {
      const result = await executeOfflineTool(...call);
      const { doc } = await stored(id);
      await setStoredEntry(`project:${id}`, { ...doc, timelines: [{ ...doc.timelines[0]!, name: 'Renamed meanwhile' }] });
      return result;
    },
  };
  await refused(applyEdit(input), 'stale_revision');
  const after = (await stored(id)).doc.timelines[0]!;
  assert.equal(after.name, 'Renamed meanwhile');
  assert.equal(after.items.find((item) => item.id === 'item-1')!.startFrame, 30);
}

// Another editor takes the project over while the draft is open, as it may when the lease has run out.
{
  const { id, revision } = await createTestProject();
  await refused(applyEdit({
    projectId: id,
    expectedRevision: revision,
    steps: [move('item-1', 90)],
    principal: caller,
    executeTool: async (...call) => {
      const result = await executeOfflineTool(...call);
      await withAtomicProjectStore((store) => {
        const key = projectEditOwnershipKey(id);
        store.writeEntry(key, { ...store.readEntry(key).value as object, leaseExpiresAt: 0 });
      });
      assert.equal((await claimOfflineProjectOwnership(id, 'next')).status, 'claimed');
      return result;
    },
  }), 'project_busy');
  assert.equal((await stored(id)).revision, revision);
}

// Each step says whether it changed anything, and the changes say what.
{
  const { id, revision } = await createTestProject();
  const { steps, changes } = await applyEdit({
    projectId: id,
    expectedRevision: revision,
    principal: caller,
    steps: [move('item-1', 90), move('item-1', 90), { tool: 'split_item', args: { itemId: 'item-0', atFrame: 10 } }, { tool: 'set_aspect_ratio', args: { ratio: '9:16' } }],
  });
  assert.deepEqual(steps, [
    { tool: 'move_item', changed: true }, { tool: 'move_item', changed: false }, { tool: 'split_item', changed: true }, { tool: 'set_aspect_ratio', changed: true },
  ]);
  assert.deepEqual(changes.map(({ tool, impact }) => [tool, impact]), [
    ['move_item', '1 clip changed'], ['split_item', '1 clip changed, 1 clip added'], ['set_aspect_ratio', 'width, height, fit changed'],
  ]);
}

// One failing step discards the steps before it and says which one failed.
{
  const { id, revision } = await createTestProject();
  const error = await refused(applyEdit({
    projectId: id, expectedRevision: revision, steps: [move('item-1', 90), move('missing', 5)], principal: caller,
  }), 'edit_rejected');
  assert.equal(error.details?.step, 1);
  assert.equal(error.details?.tool, 'move_item');
  assert.equal((await stored(id)).revision, revision);
  // The failed draft must not keep the project locked.
  assert.equal((await applyEdit({ projectId: id, expectedRevision: revision, steps: [move('item-1', 90)], principal: caller })).changed, true);
}

// Drafts and edits that change nothing leave the project and its versions alone.
{
  const { id, revision } = await createTestProject();
  const draft = await draftEdit({ projectId: id, expectedRevision: revision, steps: [move('item-1', 90)], principal: caller });
  assert.equal(draft.changed, true);
  assert.notEqual(draft.revision, revision);
  assert.equal((await stored(id)).revision, revision);
  const same = await applyEdit({ projectId: id, expectedRevision: revision, steps: [move('item-1', 30)], principal: caller });
  assert.equal(same.changed, false);
  assert.equal(same.revision, revision);
  assert.equal(await versionCount(id), 0);

  // The drafted document commits to exactly the revision the draft announced.
  const replaced = await replaceDocument({ projectId: id, expectedRevision: revision, doc: draft.doc });
  assert.deepEqual(replaced, { previousRevision: revision, revision: draft.revision, changed: true });
  assert.equal((await stored(id)).revision, draft.revision);
  await refused(replaceDocument({ projectId: id, expectedRevision: revision, doc: draft.doc }), 'stale_revision');
  assert.equal((await replaceDocument({ projectId: id, expectedRevision: draft.revision, doc: draft.doc })).changed, false);
  assert.equal(await versionCount(id), 1);
}

// Two callers with the same revision: exactly one wins, the other is told it is stale.
{
  const { id, revision } = await createTestProject();
  const outcomes = await Promise.allSettled([60, 90, 120, 150].map((startFrame) => applyEdit({
    projectId: id, expectedRevision: revision, steps: [move('item-1', startFrame)], principal: caller,
  })));
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') assert.equal((outcome.reason as ApiError).code, 'stale_revision');
  }
}

// Another editor's lease blocks a write, its saved draft is left alone, and releasing it unblocks.
{
  const { id, revision } = await createTestProject();
  const other = await OfflineExternalEditRuntime.create(id, 'the editor');
  const { editSessionId } = await other.execute('begin_edit_session', { clientName: 'other', approvalMode: 'auto' }) as { editSessionId: string };
  await other.execute('move_item', { itemId: 'item-0', startFrame: 600, editSessionId });
  const edit = { projectId: id, expectedRevision: revision, steps: [move('item-1', 90)], principal: caller };
  await refused(applyEdit(edit), 'project_busy');
  await releaseInterruptedEdits();
  await refused(applyEdit(edit), 'project_busy');
  await other.dispose();
  const draft = (await getStoredEntry(`offline-edit-session:${id}`)).value;
  const result = await applyEdit(edit);
  assert.equal(result.changes.length, 1, 'the other client\'s unsaved change is not picked up');
  assert.deepEqual((await getStoredEntry(`offline-edit-session:${id}`)).value, draft);
  const claimed = await claimOfflineProjectOwnership(id, 'next');
  assert.equal(claimed.status, 'claimed', 'the edit released its lease');
  if (claimed.status === 'claimed') await releaseProjectEditOwnership(claimed.claim);
}

// The lease of a service that was killed during an edit would block its project. The next service ends it.
{
  const { id, revision } = await createTestProject();
  const key = projectEditOwnershipKey(id);
  const edit = (expectedRevision: string, startFrame: number, executeTool?: EditInput['executeTool']) => (
    applyEdit({ projectId: id, expectedRevision, steps: [move('item-1', startFrame)], principal: caller, executeTool })
  );
  let lease: unknown;
  const { revision: current } = await edit(revision, 90, async (...call) => {
    lease = (await getStoredEntry(key)).value;
    return executeOfflineTool(...call);
  });
  await withAtomicProjectStore((store) => store.writeEntry(key, lease));
  await refused(edit(current, 120), 'project_busy');
  await releaseInterruptedEdits();
  assert.equal((await edit(current, 120)).changed, true);
}

// What is stored is stored, also if the lease cannot be ended after it: that runs out by itself.
{
  const database = new DatabaseSync(join(runtimeProfile().rootDir, 'project-store-v1.sqlite3'));
  database.exec(`CREATE TRIGGER lease_stays BEFORE UPDATE ON kv
    WHEN NEW.k LIKE 'project-edit-ownership:%' AND json_extract(NEW.v, '$.leaseExpiresAt') = 0
    BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const { error: log } = console;
  let complaints = 0;
  console.error = () => { complaints += 1; };
  for (const change of [
    (id: string, expectedRevision: string) => applyEdit({ projectId: id, expectedRevision, steps: [move('item-1', 90)], principal: caller }),
    async (id: string, expectedRevision: string) => {
      const { doc } = await stored(id);
      return replaceDocument({ projectId: id, expectedRevision, doc: { ...doc, timelines: [{ ...doc.timelines[0]!, name: 'New' }] } });
    },
  ]) {
    const { id, revision } = await createTestProject();
    const result = await change(id, revision);
    assert.notEqual(result.revision, revision);
    assert.equal((await stored(id)).revision, result.revision);
    await refused(applyEdit({ projectId: id, expectedRevision: result.revision, steps: [move('item-0', 300)], principal: caller }), 'project_busy');
  }
  console.error = log;
  assert(complaints > 0);
  database.exec('DROP TRIGGER lease_stays');
  database.close();
}

await refused(applyEdit({ projectId: 'nope', expectedRevision: 'v1-00000000', steps: [move('item-0', 1)], principal: caller }), 'not_found');
console.log('headless transaction.verify: ok');
