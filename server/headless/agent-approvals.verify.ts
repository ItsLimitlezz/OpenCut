// What a run of the built-in agent asks for that costs money or sends something away: nothing is sent
// before a person approves it, then it is sent once, and a rejection changes nothing.
import { contextFor, createTestProject, principal, refused, storeKeyOfPrincipal, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { seedKeystore } from '../keystore.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import type { ActionPolicy } from './agent-actions.ts';
import { type FakeInput, requestsTo } from './agent-test-actions.ts';
import { lastResults, startFakeProvider } from './agent-test-provider.ts';
import { type JsonObject, SCOPES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { createHeadlessApi } from './http.ts';
import { revokeMachineKey } from './machine-keys.ts';
import { OPERATIONS } from './registry.ts';

const provider = await startFakeProvider();
const { script, requests } = provider;
seedKeystore(provider.settings);
const dispatcher = createDispatcher(OPERATIONS);
const caller = principal(SCOPES);
await storeKeyOfPrincipal(SCOPES);
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, contextFor(caller)) as Promise<Record<string, any>>;

const { id: projectId } = await createTestProject();
const stored = async () => JSON.stringify((await getStoredEntry(`project:${projectId}`)).value);
const waitFor = async (runId: string) => (await call('get_agent_run', { projectId, runId, waitSeconds: 30 })).run;
const target = () => join(TEST_ROOT, randomUUID());
const READ = { name: 'read_timeline', args: {} };
const generate = (file: string, name = 'fake_video', act: FakeInput['act'] = 'accept') => (
  { name, args: { provider: file, prompt: 'A cat', act } satisfies FakeInput }
);
async function perform(policy: Partial<ActionPolicy>) {
  const { run } = await call('start_agent_run', { projectId, requestId: randomUUID(), prompt: 'Add a cat.', policy });
  return waitFor(run.id);
}

const service = createHeadlessApi();
await service.start();
try {
  for (const tool of ['fake_video', 'fake_post']) {
    // Rejected: nothing was sent, the project is the same, and the model knows why.
    const file = target();
    const before = await stored();
    script.push({ calls: [READ] }, { calls: [generate(file, tool)] }, { calls: [generate(file, tool)] }, { text: 'Done.' });
    let run = await perform({ paid: 'ask', upload: 'ask' });
    assert.deepEqual([run.status, run.waitingFor.length, run.waitingFor[0].tool], ['waiting', 1, tool], run.error);
    const [asked] = (await call('list_approvals', { projectId, runId: run.id, status: 'pending' })).approvals;
    assert.deepEqual([asked.id, asked.kind, asked.effect, asked.input], [run.waitingFor[0].approvalId, 'action', tool === 'fake_video' ? 'paid' : 'upload', generate(file).args]);
    assert.equal(requestsTo(file).length, 0);
    await call('reject_action', { projectId, approvalId: asked.id, reason: 'Too expensive' });
    run = await waitFor(run.id);
    assert.match(lastResults(requests.at(-1)!), /rejected.*Too expensive/);
    assert.deepEqual([requestsTo(file).length, await stored()], [0, before]);

    // Approved by two people at once, and once more: sent once.
    const approval = { projectId, approvalId: run.waitingFor[0].approvalId };
    assert.notEqual(approval.approvalId, asked.id);
    await Promise.all([call('approve_action', approval), call('approve_action', approval)]);
    run = await waitFor(run.id);
    await call('approve_action', approval);
    assert.equal(run.status, 'completed', run.error);
    assert.equal(requestsTo(file).length, 1);
    assert.match(lastResults(requests.at(-1)!), new RegExp(`submitted.*task-${approval.approvalId}`));
    assert.equal(await stored(), before);
  }

  // Without the policy the model cannot even ask.
  const denied = target();
  script.push({ calls: [READ] }, { calls: [generate(denied), generate(denied, 'fake_post')] }, { text: 'I may not.' });
  const run = await perform({});
  assert.deepEqual([run.status, run.steps.length, requestsTo(denied).length], ['completed', 1, 0]);
  assert.deepEqual((await call('list_approvals', { projectId, runId: run.id })).approvals, []);

  // The project changed since: it has to ask again, about the project as it is now.
  const moved = target();
  script.push({ calls: [READ] }, { calls: [generate(moved)] }, { text: 'I stop here.' });
  const late = await perform({ paid: 'ask' });
  const { revision } = await call('read_timeline', { projectId });
  await call('apply_edit', { projectId, expectedRevision: revision, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 300 } }] });
  const approval = { projectId, approvalId: late.waitingFor[0].approvalId };
  await refused(call('approve_action', approval), 'stale_revision');
  assert.equal((await waitFor(late.id)).status, 'completed');
  assert.match(lastResults(requests.at(-1)!), /stale.*Read the timeline again/);
  await refused(call('approve_action', approval), 'conflict');
  assert.equal(requestsTo(moved).length, 0);

  // Cancelled, or with a revoked key: nobody can send it any more.
  for (const [end, message] of [
    [(runId: string) => call('cancel_agent_run', { projectId, runId }), /no longer needed/],
    [() => revokeMachineKey(caller.id), /key that started this agent run/],
  ] as const) {
    const file = target();
    script.push({ calls: [READ] }, { calls: [generate(file)] });
    const doomed = await perform({ paid: 'ask' });
    await end(doomed.id);
    await refused(call('approve_action', { projectId, approvalId: doomed.waitingFor[0].approvalId }), 'conflict', message);
    assert.equal(requestsTo(file).length, 0);
  }
  assert.equal(script.length, 0);
} finally {
  await service.close();
  provider.close();
}
console.log('headless agent-approvals.verify: ok');
process.exit(0);
