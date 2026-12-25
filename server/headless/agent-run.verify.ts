// Runs of the built-in agent without a browser tab, against a provider over HTTP: what the model gets and
// may do, how clients follow a run, and what stops it.
import {
  contextFor, createTestProject, MEDIA_ROOT, principal, refused, storeKeyOfPrincipal,
} from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getStoredEntry } from '../plugins/project-store.ts';
import { seedKeystore } from '../keystore.ts';
import { carryOut } from './agent-host.ts';
import { setModelPrices } from './agent-models.ts';
import { lastResults, startFakeProvider } from './agent-test-provider.ts';
import { type JsonObject, OPERATOR, type Principal, SCOPES, type Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { replaceStillRenderer } from './frames.ts';
import { createHeadlessApi } from './http.ts';
import { issueMachineKey, revokeMachineKey } from './machine-keys.ts';
import { OPERATIONS } from './registry.ts';
import { serviceStatus } from './service-status.ts';

const provider = await startFakeProvider();
const { script, requests } = provider;
const dispatcher = createDispatcher(OPERATIONS);
const everything = SCOPES.filter((scope) => scope !== 'operate' && scope !== 'create');
const caller = principal(everything);
await storeKeyOfPrincipal(caller.scopes);
const call = (name: string, args: JsonObject, who: Principal = caller) => (
  dispatcher.dispatch(name, args, contextFor(who)) as Promise<Record<string, any>>
);

/** Starts a run and waits until it is no longer running. */
async function perform(projectId: string, request: JsonObject = {}, who?: Principal) {
  const { run } = await call('start_agent_run', { projectId, requestId: randomUUID(), prompt: 'Move the title.', ...request }, who);
  return waitFor(projectId, run.id);
}
const waitFor = async (projectId: string, runId: string) => (await call('get_agent_run', { projectId, runId, waitSeconds: 30 })).run;
const move = (startFrame: number) => ({
  name: 'apply_edit', args: { edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame } }], summary: `Move it to ${startFrame}` },
});
const READ = { name: 'read_timeline', args: {} };
const startOf = async (projectId: string) => (
  (await getStoredEntry(`project:${projectId}`)).value as any).timelines[0].items.find(({ id }: any) => id === 'item-1').startFrame;
const stored = async (projectId: string) => JSON.stringify((await getStoredEntry(`project:${projectId}`)).value);

const service = createHeadlessApi();
await service.start();
try {
  const { id: projectId, revision } = await createTestProject();

  // Without a provider there is no agent, and everything says so.
  seedKeystore({ AGENT_IMPORT_ROOTS: MEDIA_ROOT });
  await refused(perform(projectId), 'unavailable', /LLM_ANTHROPIC_API_KEY/);
  assert.deepEqual((await serviceStatus()).modelProviders, []);
  seedKeystore(provider.settings);
  assert.deepEqual((await serviceStatus()).modelProviders, ['openrouter']);

  // The whole task: look, edit twice, and say what was done.
  const policy = { edits: 'apply' };
  script.push({ calls: [READ] }, { text: 'I move it.', calls: [move(90)] }, { calls: [move(120)] }, { text: 'It starts at 120 now.' });
  const request = { projectId, requestId: randomUUID(), prompt: 'Move the title.', policy };
  await call('start_agent_run', request);
  const run = await waitFor(projectId, request.requestId);
  assert.equal(run.status, 'completed', run.error);
  assert.equal(run.answer, 'It starts at 120 now.');
  assert.equal(await startOf(projectId), 120);
  assert.deepEqual(run.steps.map(({ tool, status }: any) => [tool, status]), [['read_timeline', 'done'], ['apply_edit', 'done'], ['apply_edit', 'done']]);
  assert.equal(run.steps[1].revision, revision);
  assert.notEqual(run.revision, revision);
  assert.deepEqual([run.usage.requests, run.usage.inputTokens, run.usage.outputTokens, run.usage.costUsd], [4, 200, 20, null]);
  assert.match(run.usage.costNote, /openrouter\/model-1/);
  assert.match(lastResults(requests[2]!), /applied/);
  // The model neither sees nor chooses what the host fills in, and it does not know tools that the policy denies.
  const tools = new Map<string, any>(requests[0]!.tools.map(({ function: tool }: any) => [tool.name, tool.parameters]));
  assert.deepEqual([...tools.keys()].sort(), [
    'apply_edit', 'ask_followup_questions', 'describe_tools', 'get_job', 'inspect', 'list_assets', 'list_caption_presets', 'list_jobs',
    'read_timeline', 'render_frames', 'start_transcription',
  ]);
  assert.doesNotMatch(JSON.stringify([...tools.values()].map(({ properties, required }) => [Object.keys(properties), required])), /projectId|expectedRevision|requestId/);
  assert.match(requests[0]!.messages[0].content, /This service carries out your tool calls/);

  // Somebody at the web editor has the agent there.
  await refused(call('start_agent_run', { ...request, requestId: randomUUID() }, { ...caller, id: 'user:verify' }), 'forbidden', /machine key/);

  // The same request again is the same run, and another one needs its own id.
  assert.deepEqual((await call('start_agent_run', request)).run, run);
  await refused(call('start_agent_run', { ...request, prompt: 'Delete it.' }), 'conflict');
  const other = await createTestProject('Other');
  await refused(call('start_agent_run', { ...request, projectId: other.id }), 'conflict');
  assert.equal(requests.length, 4);

  // By default an edit waits. A rejection changes nothing and reaches the model; an approval applies exactly it.
  const before = await stored(projectId);
  script.push({ calls: [READ] }, { calls: [move(10)] }, { calls: [move(150)] }, { text: 'Done.' });
  let asked = await perform(projectId);
  assert.deepEqual([asked.status, asked.waitingFor[0].kind, asked.waitingFor[0].tool], ['waiting', 'approval', 'apply_edit']);
  const [approval] = (await call('list_approvals', { projectId, status: 'pending' })).approvals;
  assert.deepEqual([approval.id, approval.runId, approval.summary], [asked.waitingFor[0].approvalId, asked.id, 'Move it to 10']);
  await call('reject_action', { projectId, approvalId: approval.id, reason: 'Too early' });
  asked = await waitFor(projectId, asked.id);
  assert.equal(asked.status, 'waiting');
  assert.match(lastResults(requests.at(-1)!), /rejected.*Too early/);
  assert.equal(await stored(projectId), before);
  await call('approve_action', { projectId, approvalId: asked.waitingFor[0].approvalId });
  asked = await waitFor(projectId, asked.id);
  assert.equal(asked.status, 'completed', asked.error);
  assert.equal(await startOf(projectId), 150);

  // A question waits for its answer.
  script.push({ calls: [{ name: 'ask_followup_questions', args: { fields: [{ id: 'tone', label: 'Which tone?' }] } }] }, { text: 'Calm it is.' });
  const asking = await perform(projectId);
  assert.equal(asking.waitingFor[0].kind, 'question');
  await call('answer_question', { projectId, questionId: asking.waitingFor[0].questionId, answers: { tone: 'Calm' } });
  assert.equal((await waitFor(projectId, asking.id)).status, 'completed');
  assert.match(lastResults(requests.at(-1)!), /Calm/);

  // Somebody else edits: the model hears of it and does not overwrite the change with what it knew.
  script.push({ calls: [READ] }, { calls: [{ name: 'ask_followup_questions', args: { fields: [{ id: 'go', label: 'Go?' }] } }] },
    { calls: [{ name: 'list_assets', args: {} }] }, { calls: [move(10)] }, { calls: [READ] }, { calls: [move(200)] }, { text: 'Done.' });
  const late = await perform(projectId, { policy });
  const { revision: current } = await call('read_timeline', { projectId });
  await call('apply_edit', { projectId, expectedRevision: current, edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 170 } }] });
  await call('answer_question', { projectId, questionId: late.waitingFor[0].questionId, message: 'Yes' });
  const { steps } = await waitFor(projectId, late.id);
  assert.match(lastResults(requests.at(-4)!), /project has changed since you read/);
  assert.match(steps[3].error, /^stale_revision/);
  assert.deepEqual([steps[5].status, await startOf(projectId)], ['done', 200]);

  // The policy decides, not the model. It also cannot reach another project.
  const untouched = await stored(projectId);
  script.push({ calls: [READ] }, { calls: [move(10), { name: 'start_export', args: {} }, { name: 'fake_video', args: {} }] },
    { calls: [{ name: 'read_timeline', args: { projectId: other.id } }] }, { text: 'I may not.' });
  const denied = await perform(projectId, { policy: { edits: 'deny' } });
  assert.deepEqual(denied.steps.map(({ tool }: any) => tool), ['read_timeline']);
  for (const tool of ['apply_edit', 'start_export', 'fake_video']) assert.match(lastResults(requests.at(-2)!), new RegExp(`unavailable tool '${tool}'`));
  assert.match(lastResults(requests.at(-1)!), /projectId/);
  // The host refuses too, should such a call ever get to it.
  for (const { name, args } of [move(10), { name: 'start_export', args: {} }, { name: 'start_transcription', args: { assetId: 'a' } }, { name: 'fake_video', args: {} }]) {
    await refused(carryOut({ ...denied, images: true, imageChars: 0 }, { toolCallId: name, name, args, revision: denied.revision }, async () => undefined, new AbortController().signal), 'forbidden', /policy/);
  }
  assert.equal(denied.status, 'completed', denied.error);
  assert.equal(await stored(projectId), untouched);
  assert.deepEqual((await call('list_jobs', { projectId })).jobs, []);

  // A picture reaches the model as a picture, and never as text.
  const picture = Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64').replace(/=/g, 'A') + 'QUJD'.repeat(30_000);
  const previous = replaceStillRenderer(async ({ frames }) => frames.map((frame) => ({ frame, base64: picture })));
  script.push({ calls: [{ name: 'render_frames', args: { frames: [5] } }] }, { text: 'I see it.' });
  const looking = await perform(projectId);
  replaceStillRenderer(previous);
  assert.equal(looking.status, 'completed', looking.error);
  const shown = requests.at(-1)!.messages.flatMap(({ content }: any) => (Array.isArray(content) ? content : []));
  assert(shown.some((part: any) => part.type === 'image_url' && part.image_url.url.startsWith('data:image/jpeg;base64,')), JSON.stringify(shown).slice(0, 500));
  assert(!requests.at(-1)!.messages.some(({ content }: any) => JSON.stringify(typeof content === 'string' ? content : '').includes('QUJDQUJD')));

  // The budget holds, also over a pause. A larger one lets the run go on with what it knows.
  script.push({ calls: [READ] }, { calls: [READ] });
  const small = await perform(projectId, { budget: { maxRequests: 2 } });
  assert.equal(small.status, 'paused');
  assert.match(small.error, /all 2 model requests/);
  const more = { projectId, runId: small.id, requestId: randomUUID(), message: 'Finish it.', budget: { maxRequests: 3 } };
  await refused(call('continue_agent_run', more, { ...caller, id: randomUUID() }), 'forbidden', /Only the key that started/);
  script.push({ text: 'Finished.' });
  await call('continue_agent_run', more, OPERATOR);
  const large = await waitFor(projectId, small.id);
  assert.deepEqual([large.status, large.answer, large.usage.requests], ['completed', 'Finished.', 3]);
  assert.match(lastResults(requests.at(-1)!), /Finish it/);
  assert.match(JSON.stringify(requests.at(-1)!.messages), /Move the title.*item-1/);
  await call('continue_agent_run', more);
  await refused(call('continue_agent_run', { ...more, message: 'Again.' }), 'conflict');
  await refused(call('continue_agent_run', { ...more, requestId: randomUUID() }), 'conflict', /is over \(completed\)/);

  // A limit in dollars needs prices, and then it holds.
  await refused(perform(projectId, { budget: { maxCostUsd: 1 } }), 'invalid_request', /no prices/);
  for (const text of ['{', '[]', '{"model-1":{"input":1,"output":1}}', '{"openrouter/model-1":{"input":-1,"output":1}}', '{"openrouter/model-1":{"input":1}}']) {
    assert.throws(() => setModelPrices(text), /AGENT_MODEL_PRICES/);
  }
  setModelPrices('{"openrouter/model-1":{"input":2,"output":10}}');
  script.push({ text: 'Done.', usage: [100_000, 1000] });
  assert.equal((await perform(projectId, { budget: { maxCostUsd: 1 } })).usage.costUsd, 0.21);
  assert.match((await perform(projectId, { budget: { maxCostUsd: 0.000001 } })).error, /\$0\.000001 budget/);
  setModelPrices('');

  // Cancelled while it waits: over for good, nothing was changed, and its question can no longer be answered.
  script.push({ calls: [READ] }, { calls: [{ name: 'ask_followup_questions', args: { fields: [{ id: 'go', label: 'Go?' }] } }] });
  const doomed = await perform(projectId);
  const waiting = call('get_agent_run', { projectId, runId: doomed.id });
  assert.equal((await waiting).run.status, 'waiting');
  const { run: cancelled } = await call('cancel_agent_run', { projectId, runId: doomed.id });
  assert.deepEqual([cancelled.status, cancelled.error, cancelled.waitingFor, cancelled.steps[1].status], ['cancelled', undefined, [], 'stopped']);
  await refused(call('answer_question', { projectId, questionId: doomed.waitingFor[0].questionId, message: 'Yes' }), 'conflict');
  assert.deepEqual((await call('cancel_agent_run', { projectId, runId: doomed.id })).run, cancelled);
  await refused(call('continue_agent_run', { ...more, runId: doomed.id, requestId: randomUUID() }), 'conflict');
  assert.equal(await stored(projectId), untouched);

  // A run needs every right that its policy uses, and a key can only give what it has.
  const matrix: ReadonlyArray<readonly [Scope[], JsonObject | undefined, string | undefined]> = [
    [['read', 'propose', 'edit'], undefined, 'agent'],
    [['agent', 'propose'], undefined, 'read'],
    [['agent', 'read'], undefined, 'propose'],
    [['agent', 'read', 'propose'], { edits: 'apply' }, 'edit'],
    [['agent', 'read', 'propose', 'edit'], { export: 'allow' }, 'export'],
    [['agent', 'read'], { edits: 'deny' }, undefined],
  ];
  for (const [scopes, wanted, missing] of matrix) {
    const { key } = await issueMachineKey({ name: 'limited', scopes, projectId });
    const who = { ...key };
    if (missing) await refused(perform(projectId, wanted ? { policy: wanted } : {}, who), 'forbidden', new RegExp(`"${missing}" scope`));
    else {
      script.push({ text: 'Nothing to do.' });
      assert.equal((await perform(projectId, { policy: wanted }, who)).status, 'completed');
    }
    await refused(perform(other.id, {}, who), 'forbidden');
  }

  // A revoked key ends its run before the model is asked again, and before an edit is put in place.
  const { key } = await issueMachineKey({ name: 'soon gone', scopes: everything });
  script.push({ calls: [READ] }, { calls: [move(10)] });
  const orphan = await perform(projectId, {}, key);
  const count = requests.length;
  await revokeMachineKey(key.id);
  const { approvalId } = orphan.waitingFor[0];
  for (const [operation, id] of [['approve_action', 'approvalId'], ['approve_proposal', 'proposalId']] as const) {
    await refused(call(operation, { projectId, [id]: approvalId }), 'conflict', /key that started this agent run/);
  }
  await call('reject_action', { projectId, approvalId });
  const ended = await waitFor(projectId, orphan.id);
  assert.deepEqual([ended.status, /revoked/.test(ended.error), requests.length], ['failed', true, count]);
  assert.equal(await stored(projectId), untouched);

  // A list shows what there is, without what is long.
  const { runs, nextOffset } = await call('list_agent_runs', { projectId, status: 'completed', limit: 2 });
  assert.deepEqual([runs.length, nextOffset, runs[0].status, runs[0].steps], [2, 2, 'completed', undefined]);
  assert.equal(script.length, 0);
} finally {
  await service.close();
  provider.close();
}
console.log('headless agent-run.verify: ok');
process.exit(0);
