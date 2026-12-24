import { contextFor, createTestProject, fillDisk, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { readdirSync, statSync, type Stats } from 'node:fs';
import fs, { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { deleteStoredEntry, readStore, setStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { ApiError, type JsonObject, type Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { proposalOperations } from './operations/proposals.ts';
import { recoverProposals } from './proposals.ts';
import { applyEdit, requireProject } from './transaction.ts';

const dispatcher = createDispatcher(proposalOperations);
const run = (scope: Scope, name: string, args: JsonObject) => (
  dispatcher.dispatch(name, args, contextFor(principal([scope]))) as Promise<Record<string, any>>
);
const propose = (projectId: string, expectedRevision: string, startFrame = 90, itemId = 'item-1') => run('propose', 'propose_edit', {
  projectId, expectedRevision, edits: [{ tool: 'move_item', args: { itemId, startFrame } }], summary: 'Move it',
});
const approve = (projectId: string, proposalId: string) => run('review', 'approve_proposal', { projectId, proposalId });
const reject = (projectId: string, proposalId: string, reason?: string) => (
  run('review', 'reject_proposal', { projectId, proposalId, ...(reason ? { reason } : {}) })
);
const read = (projectId: string, proposalId: string, more = {}) => run('read', 'read_proposal', { projectId, proposalId, ...more });
const list = (projectId: string, more = {}) => run('read', 'list_proposals', { projectId, ...more });
const directEdit = (projectId: string, expectedRevision: string, startFrame: number, itemId = 'item-1') => applyEdit({
  projectId, expectedRevision, steps: [{ tool: 'move_item', args: { itemId, startFrame } }], principal: principal(['edit']),
});
const startOf = async (projectId: string, itemId = 'item-1') => (
  (await requireProject(projectId)).doc.timelines[0]!.items.find((item) => item.id === itemId)!.startFrame
);
const recordPath = (projectId: string, id: string, kind = 'proposals') => (
  join(runtimeProfile().rootDir, 'headless', kind, projectId, `${id}.json`)
);
const contentPath = (projectId: string, id: string) => recordPath(projectId, id, 'proposal-contents');
const contentOf = async (projectId: string, id: string) => JSON.parse(await readFile(contentPath(projectId, id), 'utf8')) as JsonObject;

const who = { id: principal([]).id, name: principal([]).name };

// Proposing leaves the project alone, reading shows the outcome, approving puts exactly that in place.
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  assert.deepEqual(
    { ...proposal, id: 0, createdAt: 0, resultRevision: 0 },
    { id: 0, projectId: id, status: 'pending', summary: 'Move it', createdAt: 0, createdBy: who, baseRevision: revision, resultRevision: 0 },
  );
  assert.equal((await requireProject(id)).revision, revision);

  const shown = await read(id, proposal.id);
  assert.equal(shown.proposal.edits[0].tool, 'move_item');
  assert.equal(shown.proposal.changes.length, 1);
  assert.equal(shown.preview.items.find((item: { id: string }) => item.id === 'item-1').startFrame, 90);
  assert.equal((await read(id, proposal.id, { limit: 1 })).preview.nextOffset, 1);
  await refused(read(id, proposal.id, { timelineId: 'missing' }), 'not_found');
  // Lists load every record of a project, so neither the edits nor the document may be in there.
  assert.deepEqual(JSON.parse(await readFile(recordPath(id, proposal.id), 'utf8')), proposal);

  const approved = await approve(id, proposal.id);
  assert.equal((await requireProject(id)).revision, proposal.resultRevision);
  assert.equal(await startOf(id), 90);
  assert.deepEqual(
    [approved.previousRevision, approved.revision, approved.changed, approved.proposal.status],
    [revision, proposal.resultRevision, true, 'approved'],
  );
  assert.deepEqual(approved.proposal.decidedBy, who);
  assert(Number.isInteger(approved.proposal.decidedAt));

  // Decided: the same answer again, also after later edits. The edits are kept, the document is not.
  await directEdit(id, approved.revision, 200);
  assert.deepEqual(await approve(id, proposal.id), approved);
  assert.equal(await startOf(id), 200);
  await refused(reject(id, proposal.id), 'conflict');
  const after = await read(id, proposal.id);
  assert.equal(after.preview, null);
  assert.equal(after.proposal.stale, undefined);
  assert.deepEqual([after.proposal.edits, after.proposal.changes], [shown.proposal.edits, shown.proposal.changes]);
  assert.equal((await contentOf(id, proposal.id)).doc, undefined);
}

// A project that moved on is never overwritten: the proposal is stale, stays pending, and can be rejected.
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const { revision: current } = await directEdit(id, revision, 400, 'item-0');
  assert.equal((await list(id)).proposals[0].stale, true);
  assert.equal((await read(id, proposal.id)).proposal.stale, true);
  const error = await refused(approve(id, proposal.id), 'stale_revision');
  assert.deepEqual(error.details, { expectedRevision: revision, currentRevision: current });
  assert.equal((await requireProject(id)).revision, current);
  assert.equal((await list(id, { status: 'pending' })).proposals.length, 1);

  const rejected = await reject(id, proposal.id, 'Outdated');
  assert.equal(rejected.proposal.status, 'rejected');
  assert.equal(rejected.proposal.reason, 'Outdated');
  assert.deepEqual(rejected.proposal.decidedBy, who);
  assert.deepEqual(await reject(id, proposal.id, 'Again'), rejected);
  await refused(approve(id, proposal.id), 'conflict');
  assert.equal((await read(id, proposal.id)).preview, null);
  await refused(propose(id, revision), 'stale_revision');
}

// An approval is stored together with the change of the project. If the proposal itself cannot follow at
// once (a full disk, a killed service), nobody sees it as pending, whatever happens to the project next.
{
  const log = console.error;
  console.error = () => undefined;
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const approvals = async (projectId: string) => Object.keys((await readStore()).entries).filter((key) => key.startsWith(`headless-approval:${projectId}:`));
  const free = await fillDisk();
  const approved = await approve(id, proposal.id);
  assert.deepEqual([approved.proposal.status, approved.revision], ['approved', proposal.resultRevision]);
  await directEdit(id, approved.revision, 200);
  assert.equal((await approvals(id)).length, 1);
  for (const isFull of [true, false]) {
    if (!isFull) free();
    assert.deepEqual((await list(id)).proposals, [approved.proposal]);
    assert.equal((await list(id, { status: 'pending' })).proposals.length, 0);
    assert.deepEqual(await approve(id, proposal.id), approved);
    await refused(reject(id, proposal.id), 'conflict');
    assert.equal((await read(id, proposal.id)).preview, null);
  }
  assert.equal(await startOf(id), 200);
  assert.deepEqual(JSON.parse(await readFile(recordPath(id, proposal.id), 'utf8')), approved.proposal);
  assert.equal((await contentOf(id, proposal.id)).doc, undefined);
  assert.deepEqual(await approvals(id), []);

  // An approval that never got to its proposal goes with a project that is deleted for good.
  const purged = await createTestProject('Purged');
  const { proposal: approvedLast } = await propose(purged.id, purged.revision);
  const freeAgain = await fillDisk();
  await approve(purged.id, approvedLast.id);
  freeAgain();
  assert.equal((await approvals(purged.id)).length, 1);
  await deleteStoredEntry(`project:${purged.id}`);
  assert.deepEqual(await approvals(purged.id), []);
  console.error = log;
}

// A rejection that cannot be stored leaves the proposal as it was, still with its preview, also if the
// disk has room for everything else.
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const before = await read(id, proposal.id);
  const records = dirname(recordPath(id, proposal.id));
  const isDecision = ({ ino }: Stats) => readdirSync(records).some((name) => statSync(join(records, name)).ino === ino);
  const free = await fillDisk(isDecision);
  await refused(reject(id, proposal.id), 'storage_full').finally(free);
  assert.deepEqual(await read(id, proposal.id), before);
  assert.equal((await approve(id, proposal.id)).revision, proposal.resultRevision);
}

// What a killed service did not get to finish is finished at the next start: contents without their
// proposal go, and so does the document of a decided one.
{
  const { id, revision } = await createTestProject();
  const { proposal: decided } = await propose(id, revision);
  const content = await readFile(contentPath(id, decided.id), 'utf8');
  await reject(id, decided.id);
  await writeFile(contentPath(id, decided.id), content);
  const { proposal } = await propose(id, revision);
  const pending = await contentOf(id, proposal.id);
  const unknown = contentPath(id, '00000000-0000-4000-8000-000000000000');
  await writeFile(unknown, '{}');
  await recoverProposals();
  assert.deepEqual((await readdir(dirname(unknown))).sort(), [decided.id, proposal.id].sort().map((name) => `${name}.json`));
  const { doc: _doc, ...rest } = JSON.parse(content);
  assert.deepEqual(await contentOf(id, decided.id), rest);
  assert.deepEqual(await contentOf(id, proposal.id), pending);
}

// Decisions at the same moment: one wins, and the project agrees with it.
for (const order of ['approve first', 'reject first']) {
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const decisions = [() => approve(id, proposal.id), () => reject(id, proposal.id)];
  if (order === 'reject first') decisions.reverse();
  const outcomes = await Promise.allSettled(decisions.map((decision) => decision()));
  const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason as ApiError] : []));
  assert.deepEqual(failures.map(({ code }) => code), ['conflict'], order);
  const { status } = (await list(id)).proposals[0];
  assert.equal(await startOf(id), status === 'approved' ? 90 : 30);
}
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const [one, two, shown] = await Promise.all([approve(id, proposal.id), approve(id, proposal.id), read(id, proposal.id)]);
  assert.deepEqual(one, two);
  // A read waits its turn too, or it could find the pending record and then no document.
  assert.deepEqual([shown.proposal.status, shown.preview], ['approved', null]);
}

// Two proposals from one revision: the second cannot undo the first.
{
  const { id, revision } = await createTestProject();
  const first = (await propose(id, revision, 90)).proposal;
  const second = (await propose(id, revision, 120)).proposal;
  await approve(id, first.id);
  await refused(approve(id, second.id), 'stale_revision');
  assert.equal(await startOf(id), 90);
  assert.deepEqual((await list(id, { status: 'approved' })).proposals.map((entry: { id: string }) => entry.id), [first.id]);
}

// Bad requests store nothing, and a proposal is only visible in its own project.
{
  const { id, revision } = await createTestProject();
  const other = await createTestProject('Other');
  await refused(propose(id, revision, 30), 'invalid_request');
  await refused(propose(id, revision, 30, 'missing'), 'edit_rejected');
  await refused(run('propose', 'propose_edit', {
    projectId: id, expectedRevision: revision, edits: [{ tool: 'import_local_media', args: {} }], summary: 'Import',
  }), 'invalid_request');
  // An action that needs the editor is refused before the revision is even looked at.
  await refused(run('propose', 'propose_edit', {
    projectId: id, expectedRevision: 'v0-old', edits: [{ tool: 'manage_effects', args: { action: 'isolate_person' } }], summary: 'Isolate',
  }), 'invalid_request');
  assert.deepEqual(await list(id), { projectId: id, proposals: [], nextOffset: null });
  const { proposal } = await propose(id, revision);
  await refused(approve(other.id, proposal.id), 'not_found');
  await refused(read(other.id, proposal.id), 'not_found');
}

// A tool that applies half of what was asked and only reports `ok: false` must not become a proposal.
{
  const { id } = await createTestProject();
  const { doc } = await requireProject(id);
  const media = {
    name: 'talk.mp4', src: '/media/uploads/talk.mp4', durationInFrames: 90, transcript: [{ text: 'Hello', start: 0, end: 500 }],
  };
  await setStoredEntry(`project:${id}`, {
    ...doc,
    assets: [{ ...media, id: 'asset-talk', kind: 'video' }],
    timelines: [{
      ...doc.timelines[0]!,
      items: [{ ...media, id: 'talk', track: 'track_v1', kind: 'video', startFrame: 0, sourceAssetId: 'asset-talk' }],
    }],
  });
  const overrides = JSON.stringify({ overrides: [{ wordIndex: 0, text: 'Hi' }, { wordIndex: 99, text: '?' }] });
  const error = await refused(run('propose', 'propose_edit', {
    projectId: id,
    expectedRevision: (await requireProject(id)).revision,
    edits: [
      { tool: 'edit_captions', args: { action: 'enable' } },
      { tool: 'edit_captions', args: { action: 'display_text', json: overrides } },
    ],
    summary: 'Fix the captions',
  }), 'edit_rejected');
  assert.equal(error.details?.step, 1);
  assert.equal((await list(id)).proposals.length, 0);
}

// Limits: 50 pending even when they arrive together; the newest 200 decisions, by decision time, are kept.
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const template = JSON.parse(await readFile(recordPath(id, proposal.id), 'utf8'));
  const seed = async (index: number, more: JsonObject) => {
    const seeded = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    await writeFile(recordPath(id, seeded), JSON.stringify({ ...template, id: seeded, createdAt: index, ...more }));
    return seeded;
  };
  const decidedFirst = await seed(999, { status: 'rejected', decidedAt: 1 });
  await writeFile(contentPath(id, decidedFirst), '{}');
  const decidedLast = await seed(1, { status: 'rejected', decidedAt: 5000 });
  await Promise.all(Array.from({ length: 199 }, (_, index) => (
    seed(1000 + index, { status: 'rejected', decidedAt: 1000 + index })
  )));
  await Promise.all(Array.from({ length: 48 }, (_, index) => seed(2000 + index, {})));

  const outcomes = await Promise.allSettled([propose(id, revision, 91), propose(id, revision, 92)]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  await refused(propose(id, revision, 93), 'conflict');
  const rejected = (await list(id, { status: 'rejected', limit: 500 })).proposals.map((entry: { id: string }) => entry.id);
  assert.equal(rejected.length, 200);
  assert(!rejected.includes(decidedFirst));
  assert(rejected.includes(decidedLast));
  assert.equal((await readdir(join(contentPath(id, 'x'), '..'))).length, 2, 'the content goes with its proposal');

  const firstPage = await list(id, { status: 'pending', limit: 30 });
  const rest = await list(id, { status: 'pending', offset: firstPage.nextOffset });
  assert.deepEqual([firstPage.proposals.length, firstPage.nextOffset, rest.proposals.length, rest.nextOffset], [30, 30, 20, null]);
  assert(firstPage.proposals[0].createdAt >= firstPage.proposals[1].createdAt);

  await propose(id, (await approve(id, proposal.id)).revision, 93);
}

// An approval that comes while a list is being made, after the look at its proposal and before the one at
// the project, is not taken for a change that makes the proposal stale.
{
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const { readFile: readFromDisk } = fs;
  let looks = 0;
  fs.readFile = (async (path: string, ...rest: []) => {
    const text = await readFromDisk(path, ...rest);
    if (path === recordPath(id, proposal.id) && (looks += 1) === 2) await approve(id, proposal.id);
    return text;
  }) as typeof readFromDisk;
  syncBuiltinESMExports();
  const { proposals: [shown] } = await list(id);
  fs.readFile = readFromDisk;
  syncBuiltinESMExports();
  assert.equal((await requireProject(id)).revision, proposal.resultRevision, 'it was approved meanwhile');
  assert.deepEqual([shown.status, shown.stale], ['approved', undefined]);
}

// Damaged files: nothing but the edit that was proposed is ever put in place.
{
  const log = console.error;
  console.error = () => undefined;
  const { id, revision } = await createTestProject();
  const { proposal } = await propose(id, revision);
  const path = contentPath(id, proposal.id);
  const intact = await readFile(path, 'utf8');
  const content = await contentOf(id, proposal.id);
  for (const damaged of [
    intact.replaceAll('"startFrame":90', '"startFrame":91'),
    ...[{}, null, 'text', undefined].map((doc) => JSON.stringify({ ...content, doc })),
    null,
  ]) {
    assert.notEqual(damaged, intact);
    await (damaged === null ? rm(path) : writeFile(path, damaged));
    await refused(read(id, proposal.id), 'conflict');
    await refused(approve(id, proposal.id), 'conflict');
    assert.equal((await requireProject(id)).revision, revision);
  }
  assert.equal((await list(id, { status: 'pending' })).proposals.length, 1);
  assert.equal((await reject(id, proposal.id)).proposal.status, 'rejected');
  const { proposal: shown } = await read(id, proposal.id);
  assert.deepEqual([shown.edits, shown.changes], [null, null]);

  await writeFile(recordPath(id, proposal.id), JSON.stringify({ ...proposal, status: 'open' }));
  await refused(approve(id, proposal.id), 'not_found');
  assert.equal((await list(id)).proposals.length, 0);
  console.error = log;
}
console.log('headless proposals.verify: ok');
