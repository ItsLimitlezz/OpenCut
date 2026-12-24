// External actions of an agent run: nothing is sent without an approval of exactly that request,
// and never twice. The provider is a fake that counts what reaches it.
import { contextFor, createTestProject, fillDisk, principal, storeKeyOfPrincipal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import {
  type ActionPolicy, type ActionRecord, approveAction, findAction, recoverActions, requestAction, stopActions,
  waitForAction, withdrawActions,
} from './agent-actions.ts';
import { fake, type FakeInput, requestsTo } from './agent-test-actions.ts';
import type { JsonObject, Principal, Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { approvalOperations } from './operations/approvals.ts';
import { createProposal, findProposal, waitForProposal } from './proposals.ts';
import { applyEdit } from './transaction.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

// The time limits do not keep the process alive. In the service, its listener does.
const alive = setTimeout(() => { throw new Error('something never ended'); }, 180_000);

const dispatcher = createDispatcher(approvalOperations);
const agent = principal(['read', 'propose', 'agent']);
await storeKeyOfPrincipal(agent.scopes);
const reviewer: Principal = { ...principal(['review']), id: randomUUID(), name: 'reviewer' };
const who = ({ id, name }: Principal) => ({ id, name });
const run = (scope: Scope, name: string, args: JsonObject, signal?: AbortSignal) => (
  dispatcher.dispatch(name, args, contextFor({ ...reviewer, scopes: [scope] }, signal)) as Promise<Record<string, any>>
);
const approve = async ({ projectId, id }: Pick<ActionRecord, 'projectId' | 'id'>) => (await run('review', 'approve_action', { projectId, approvalId: id })).approval;
const reject = async ({ projectId, id }: Pick<ActionRecord, 'projectId' | 'id'>, reason?: string) => (
  (await run('review', 'reject_action', { projectId, approvalId: id, ...(reason ? { reason } : {}) })).approval
);
const list = async (projectId: string, more = {}) => (await run('read', 'list_approvals', { projectId, ...more })).approvals;

const ASK: ActionPolicy = { paid: 'ask', upload: 'ask' };
const { id: projectId, revision } = await createTestProject();
const never = new AbortController().signal;

function request(input: Partial<FakeInput> = {}, more: Partial<Parameters<typeof requestAction>[0]> = {}) {
  return {
    projectId, revision, runId: 'run-1', toolCallId: randomUUID(), tool: 'fake_video', policy: ASK, principal: agent,
    input: { provider: join(TEST_ROOT, randomUUID()), prompt: 'A cat', act: 'accept', ...input } satisfies FakeInput, ...more,
  };
}
const sent = ({ input }: Pick<ActionRecord, 'input'>) => requestsTo((input as FakeInput).provider).length;
const recordPath = ({ projectId: project, id }: ActionRecord) => join(runtimeProfile().rootDir, 'headless', 'actions', project, `${id}.json`);
const move = (project: string, expectedRevision: string, startFrame: number) => applyEdit({
  projectId: project, expectedRevision, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame } }], principal: principal(['edit']),
});

// It waits with its cost, is sent once when somebody approves it, and the run hears of it.
{
  const asked = request();
  const action = await requestAction(asked);
  const waiting = waitForAction(projectId, action.id, never);
  const [shown] = await list(projectId, { status: 'pending', runId: 'run-1' });
  assert.deepEqual(shown, { ...action, kind: 'action' });
  assert.deepEqual(
    [shown.tool, shown.effect, shown.input, shown.estimate, shown.revision, shown.createdBy, shown.toolCallId],
    ['fake_video', 'paid', asked.input, { costUsd: 0.5, note: 'One video of "A cat".' }, revision, who(agent), asked.toolCallId],
  );
  assert.equal(sent(action), 0);
  assert.deepEqual(await requestAction(asked), action, 'the same call is one request');
  // Records are JSON, which has no undefined.
  assert.deepEqual(await requestAction({ ...asked, input: { ...asked.input, seed: undefined } }), action);
  assert.equal((await list(projectId)).length, 1);
  assert.deepEqual(await list(projectId, { runId: 'other' }), []);

  const approved = await approve(action);
  assert.deepEqual([approved.status, approved.jobId, approved.decidedBy], ['submitted', `task-${action.id}`, who(reviewer)]);
  assert.deepEqual({ ...await waiting, kind: 'action' }, approved);
  assert.deepEqual(await approve(action), approved);
  await recoverActions(); // As after a restart.
  assert.deepEqual(await approve(action), approved);
  assert.deepEqual({ ...await requestAction(asked), kind: 'action' }, approved);
  await refused(reject(action), 'conflict');
  assert.equal(sent(action), 1);
}

// Many approvals at the same moment send it once, and so does an approval against a rejection.
{
  const action = await requestAction(request());
  const all = await Promise.all(Array.from({ length: 5 }, () => approve(action)));
  for (const answer of all) assert.deepEqual(answer, all[0]);
  assert.equal(sent(action), 1);

  const contested = await requestAction(request());
  const [rejection, approval] = await Promise.allSettled([reject(contested), approve(contested)]);
  assert.notEqual(rejection.status, approval.status, 'whichever comes first wins');
  assert.equal(sent(contested), approval.status === 'fulfilled' ? 1 : 0);
}

// The caller hangs up while it is sent. That stops nothing.
{
  const action = await requestAction(request());
  const { status } = await approveAction(projectId, action.id, reviewer, AbortSignal.abort());
  assert.equal(status, 'submitting');
  assert.equal((await waitForAction(projectId, action.id, never)).status, 'submitted');
  assert.equal(sent(action), 1);
}

// What the policy does not name, what nobody knows and what is not valid is not even stored.
{
  const before = (await list(projectId)).length;
  await refused(requestAction(request({}, { policy: { paid: 'deny', upload: 'ask' } })), 'forbidden');
  await refused(requestAction(request({}, { tool: 'fake_post', policy: { paid: 'ask', upload: 'deny' } })), 'forbidden');
  await refused(requestAction(request({}, { policy: {} as ActionPolicy })), 'forbidden');
  await refused(requestAction(request({}, { policy: { paid: 'allow' } as unknown as ActionPolicy })), 'forbidden');
  await refused(requestAction(request({}, { tool: 'launch_rocket' })), 'invalid_request');
  await refused(requestAction(request({}, { input: { prompt: 1 } })), 'invalid_request', /prompt must be string/);
  await refused(requestAction(request({ prompt: 'x'.repeat(65_536) })), 'invalid_request', /64 KiB/);
  await refused(requestAction(request({}, { revision: 'v0-old' })), 'stale_revision');
  assert.equal((await list(projectId)).length, before);
  const upload = await requestAction(request({}, { tool: 'fake_post' }));
  assert.deepEqual([upload.effect, upload.estimate.costUsd], ['upload', null]);
  assert.equal(sent(upload), 0);
  await reject(upload);

  // A call id that was used for something else does not get that one's approval.
  const provider = join(TEST_ROOT, randomUUID());
  const asked = request({ provider });
  await approve(await requestAction(asked));
  await refused(requestAction({ ...asked, input: { ...asked.input, prompt: 'A dog' } }), 'conflict');
  assert.equal(requestsTo(provider).length, 1);
  assert.notEqual((await requestAction({ ...asked, runId: 'run-2' })).id, (await requestAction(asked)).id);
}

// Rejecting changes nothing in the project, and is final.
{
  const { id, revision: at } = await createTestProject('Rejected');
  const bytes = JSON.stringify((await getStoredEntry(`project:${id}`)).value);
  const action = await requestAction(request({}, { projectId: id, revision: at }));
  const waiting = waitForAction(id, action.id, never);
  const rejected = await reject(action, 'Too expensive');
  assert.deepEqual([rejected.status, rejected.reason, rejected.decidedBy], ['rejected', 'Too expensive', who(reviewer)]);
  assert.equal((await waiting).reason, 'Too expensive');
  assert.deepEqual(await reject(action, 'Again'), rejected);
  await refused(approve(action), 'conflict');
  assert.equal(sent(action), 0);
  assert.equal(JSON.stringify((await getStoredEntry(`project:${id}`)).value), bytes);
  // Another project's id does not lead to it.
  await refused(approve({ projectId, id: action.id }), 'not_found');
}

// An approval is only good for the project as the run saw it.
{
  const { id, revision: at } = await createTestProject('Moved on');
  const action = await requestAction(request({}, { projectId: id, revision: at }));
  const waiting = waitForAction(id, action.id, never);
  const { revision: current } = await move(id, at, 200);
  assert.equal((await list(id))[0].stale, true);
  const error = await refused(approve(action), 'stale_revision');
  assert.deepEqual(error.details, { expectedRevision: at, currentRevision: current });
  assert.equal((await waiting).status, 'stale');
  // Also once the project is back where it was: the run has moved on.
  assert.equal((await move(id, current, 30)).revision, at);
  await refused(approve(action), 'conflict');
  assert.equal(sent(action), 0);
}

// Only what was shown is sent: a record that was changed on disk is not.
{
  const action = await requestAction(request());
  const intact = await readFile(recordPath(action), 'utf8');
  for (const changes of [
    { input: { ...action.input, prompt: 'A dog' } }, { tool: 'fake_blind' }, { estimate: { ...action.estimate, costUsd: 0 } }, { effect: 'upload' },
  ]) {
    await writeFile(recordPath(action), JSON.stringify({ ...action, ...changes }));
    await refused(approve(action), 'conflict', /damaged/);
  }
  await writeFile(recordPath(action), intact);
  assert.equal(sent(action), 0);
  assert.equal((await approve(action)).status, 'submitted');
}

// How sending can go wrong. A refusal is certain. Otherwise the provider is asked, and nothing is sent again.
{
  const failed = await approve(await requestAction(request({ act: 'refuse' })));
  assert.deepEqual([failed.status, failed.message], ['failed', 'The provider refused the prompt.']);
  await refused(reject(failed), 'conflict', /already approved/);

  const lost = await requestAction(request({ act: 'lose' }));
  assert.deepEqual([(await approve(lost)).status, sent(lost)], ['submitted', 1], 'it had arrived');

  const blind = await requestAction(request({ act: 'lose' }, { tool: 'fake_blind' }));
  const unknown = await approve(blind);
  assert.equal(unknown.status, 'outcome_unknown');
  assert.match(unknown.message, /account of the provider/);
  assert.equal((await approve(blind)).status, 'outcome_unknown');
  assert.equal(sent(blind), 1);

  // The provider was down for the lookup too. Approving again asks it again.
  const down = await requestAction(request({ act: 'lose' }));
  fake.lookup = 'fail';
  assert.equal((await approve(down)).status, 'outcome_unknown');
  fake.lookup = 'answer';
  const found = await approve(down);
  assert.deepEqual([found.status, found.jobId, found.message, found.decidedBy], ['submitted', `task-${down.id}`, undefined, who(reviewer)]);
  assert.equal(sent(down), 1);
}

// A provider that never answers is given up, even if its code ignores the signal.
{
  const { timeout } = AbortSignal;
  const action = await requestAction(request({ act: 'hang' }, { tool: 'fake_blind' }));
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 16 * 60_000 ? 50 : ms);
  const { status } = await approve(action);
  AbortSignal.timeout = timeout;
  assert.equal(status, 'outcome_unknown');
  assert(existsSync(`${(action.input as FakeInput).provider}.aborted`));
}

// A full disk. Before sending, that prevents it. Afterwards, the outcome is kept in memory and stored at the end.
{
  const action = await requestAction(request());
  const free = await fillDisk();
  await refused(approve(action), 'storage_full').finally(free);
  assert.deepEqual([(await findAction(projectId, action.id))!.status, sent(action)], ['pending', 0]);

  let writes = 0;
  const freeAgain = await fillDisk((file) => file.isFile() && (writes += 1) > 1);
  const approved = await approve(action);
  assert.equal(approved.status, 'submitted');
  assert.deepEqual(await approve(action), approved);
  assert.deepEqual((await list(projectId)).find(({ id }: ActionRecord) => id === action.id), approved);
  assert.equal(JSON.parse(await readFile(recordPath(action), 'utf8')).status, 'submitting');
  freeAgain();
  await stopActions();
  assert.deepEqual({ ...JSON.parse(await readFile(recordPath(action), 'utf8')), kind: 'action' }, approved);
  assert.equal(sent(action), 1);
  await recoverActions();
}

// A stop lets go of what is being sent and leaves the rest to the next service, which only looks for it.
{
  const [hanging, pending] = [await requestAction(request({ act: 'hang' })), await requestAction(request())];
  const answer = approve(hanging);
  while (!sent(hanging)) await delay(5);
  const { lookups } = fake;
  // Approving it again meanwhile only waits for the same answer.
  assert.equal((await approveAction(projectId, hanging.id, reviewer, AbortSignal.abort())).status, 'submitting');
  const stopped = stopActions();
  await refused(approve(pending), 'unavailable');
  await stopped;
  assert.equal((await answer).status, 'submitting');
  assert.equal(fake.lookups, lookups, 'nobody waits for a provider now');
  await recoverActions();
  assert.equal((await waitForAction(projectId, hanging.id, never)).status, 'submitted');
  assert.deepEqual([sent(hanging), sent(pending)], [1, 0]);
  assert.equal((await approve(pending)).status, 'submitted');
}

// When a run has ended, what it still waited for cannot be approved any more. Other runs keep theirs.
{
  const [ended, other] = [await requestAction(request({}, { runId: 'ended' })), await requestAction(request({}, { runId: 'other' }))];
  const waiting = waitForAction(projectId, ended.id, never);
  await withdrawActions(projectId, 'ended');
  assert.equal((await waiting).status, 'withdrawn');
  await refused(approve(ended), 'conflict');
  assert.deepEqual([sent(ended), (await approve(other)).status], [0, 'submitted']);
}

// Waiting ends with its signal and leaves the request alone.
{
  const action = await requestAction(request());
  const stop = new AbortController();
  const waiting = waitForAction(projectId, action.id, stop.signal);
  await delay(20);
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal((await findAction(projectId, action.id))!.status, 'pending');
}

// An edit that a run proposes: one proposal for one tool call, in the same list and decided in the same way.
{
  const { id, revision: at } = await createTestProject('Edits');
  const origin = { runId: 'run-1', toolCallId: 'call-1' };
  const edit = { projectId: id, expectedRevision: at, summary: 'Move it', principal: agent, origin, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }] };
  const [first, again] = await Promise.all([createProposal(edit), createProposal(edit)]);
  assert.deepEqual(first, again);
  assert.deepEqual([first.runId, first.toolCallId], ['run-1', 'call-1']);
  await refused(createProposal({ ...edit, summary: 'Something else' }), 'conflict');
  const action = await requestAction(request({}, { projectId: id, revision: at, runId: 'run-2' }));
  assert.deepEqual((await list(id)).map((entry: { kind: string }) => entry.kind).sort(), ['action', 'edit']);
  const [shown] = await list(id, { runId: 'run-1' });
  assert.deepEqual([shown.id, shown.changes.length, shown.changes[0].tool], [first.id, 1, 'move_item']);

  const waiting = waitForProposal(id, first.id, never);
  const answer = await run('review', 'approve_action', { projectId: id, approvalId: first.id });
  assert.deepEqual([answer.approval.kind, answer.approval.status, answer.revision, answer.changed], ['edit', 'approved', first.resultRevision, true]);
  assert.equal((await waiting).status, 'approved');
  // The run was interrupted before it noted that, and makes the call again: the edit is not made twice.
  assert.equal((await createProposal(edit)).status, 'approved');
  assert.equal((await list(id, { status: 'approved' })).length, 1);
  assert.equal((await list(id, { status: 'pending' }))[0].stale, true);
  await refused(approve(action), 'stale_revision');

  const turnedDown = await createProposal({ ...edit, expectedRevision: first.resultRevision, origin: { ...origin, toolCallId: 'call-2' }, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 200 } }] });
  const decision = waitForProposal(id, turnedDown.id, never);
  assert.deepEqual([(await reject(turnedDown as never, 'No')).kind, (await decision).reason], ['edit', 'No']);
  assert.equal((await findProposal(id, turnedDown.id))!.status, 'rejected');
  await refused(approve({ projectId: id, id: randomUUID() }), 'not_found');
}

// Deciding needs the review scope, and a project holds 50 open requests, also when they arrive together.
{
  const { id, revision: at } = await createTestProject('Full');
  const [action] = await Promise.all(Array.from({ length: 49 }, () => requestAction(request({}, { projectId: id, revision: at }))));
  await refused(run('edit', 'approve_action', { projectId: id, approvalId: action!.id }), 'forbidden');
  await refused(run('propose', 'reject_action', { projectId: id, approvalId: action!.id }), 'forbidden');
  const outcomes = await Promise.allSettled([1, 2].map(() => requestAction(request({}, { projectId: id, revision: at }))));
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  await reject(action!);
  await requestAction(request({}, { projectId: id, revision: at }));
  // Only the newest 200 closed ones are kept, and open ones always.
  await Promise.all(Array.from({ length: 205 }, (_, index) => {
    const old = { ...action!, id: randomUUID(), status: 'rejected' as const, createdAt: index };
    return writeFile(recordPath(old), JSON.stringify(old));
  }));
  await reject((await list(id, { status: 'pending' })).at(-1));
  await requestAction(request({}, { projectId: id, revision: at }));
  const kept = await list(id, { limit: 500 });
  assert.equal(kept.length, 250);
}

const expected = /may not have gone through|could not find out what became|could not store what became|approve_action failed .*disk full/;
assert.deepEqual(logged.filter((line) => !expected.test(line)), []);
clearTimeout(alive);
console.log('headless agent-actions.verify: ok');
