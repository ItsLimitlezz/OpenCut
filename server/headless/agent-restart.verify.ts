// The service is killed while runs of the built-in agent are at different points of their work. The next
// one goes on with each of them, and nothing happens twice. Takes half a minute, because a killed
// service keeps its claim on a run for that long.
import { contextFor, createTestProject, principal, refused, storeKeyOfPrincipal, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildRunContinuationMessages } from '../agent-runs/run-continuation-messages.ts';
import { runRecoveryKeyOf } from '../agent-runs/run-recovery-runtime.ts';
import { runRecoveryStore } from '../agent-runs/run-recovery-store.ts';
import type { RunRecoveryRun } from '../agent-runs/run-recovery-store-records.ts';
import { getRun } from '../agent-runs/store.ts';
import { seedKeystore } from '../keystore.ts';
import { getStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { agentRuns } from './agent-run-record.ts';
import { type FakeInput, requestsTo } from './agent-test-actions.ts';
import { lastResults, promptOf, startFakeProvider } from './agent-test-provider.ts';
import { type JsonObject, SCOPES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { createHeadlessApi } from './http.ts';
import { OPERATIONS } from './registry.ts';

const provider = await startFakeProvider();
const { scripts } = provider;
seedKeystore(provider.settings);
const caller = principal(SCOPES);
await storeKeyOfPrincipal(SCOPES);
const dispatcher = createDispatcher(OPERATIONS);
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, contextFor(caller)) as Promise<Record<string, any>>;

const READ = { calls: [{ name: 'read_timeline', args: {} }] };
const edit = (tool: string, args: JsonObject) => ({ calls: [{ name: 'apply_edit', args: { edits: [{ tool, args }], summary: 'Change it' } }] });
const video = join(TEST_ROOT, 'video');
const PAID = { calls: [{ name: 'fake_video', args: { provider: video, prompt: 'A cat', act: 'accept' } satisfies FakeInput }] };

/** Each run has a project of its own. The last one kills the service. */
const tasks = {
  'ask for an edit': [READ, edit('move_item', { itemId: 'item-1', startFrame: 90 })],
  'ask for a video': [READ, PAID],
  'wait for the model': [READ, { hang: true as const }],
  'lose the talk': [READ, PAID],
  'double a title': [READ, edit('duplicate_item', { itemId: 'item-1' })],
};
const runs = await Promise.all(Object.entries(tasks).map(async ([prompt, script]) => {
  scripts.set(prompt, [...script]);
  const { id: projectId } = await createTestProject(prompt);
  return { projectId, requestId: randomUUID(), prompt, policy: { edits: prompt.startsWith('double') ? 'apply' : 'ask', paid: 'ask' }, budget: { maxRequests: 4 } };
}));
const [edited, paid, thinking, lost, doubled] = runs.map(({ projectId, requestId }) => ({ projectId, runId: requestId }));
const itemsOf = async (projectId: string) => ((await getStoredEntry(`project:${projectId}`)).value as any).timelines[0].items;
const read = async (run: JsonObject, waitSeconds = 55) => (await call('get_agent_run', { ...run, waitSeconds })).run;

const script = join(TEST_ROOT, 'service.mts');
const module = (path: string) => JSON.stringify(import.meta.resolve(path));
writeFileSync(script, `
  import ${module('./agent-test-actions.ts')};
  import { seedKeystore } from ${module('../keystore.ts')};
  import { RunRecoveryStore } from ${module('../agent-runs/run-recovery-store.ts')};
  import { createHeadlessApi } from ${module('./http.ts')};
  import { createDispatcher } from ${module('./dispatch.ts')};
  import { OPERATIONS } from ${module('./registry.ts')};
  const runs = ${JSON.stringify(runs)};
  const principal = ${JSON.stringify(caller)};
  const { signal } = new AbortController();
  const { dispatch } = createDispatcher(OPERATIONS);
  seedKeystore(${JSON.stringify(provider.settings)});
  await createHeadlessApi().start();
  // The edit is in the project, and the loop is about to hear of it.
  const { recordBrowserOutcome } = RunRecoveryStore.prototype;
  RunRecoveryStore.prototype.recordBrowserOutcome = function (key, outcome) {
    if (outcome.result?.status === 'applied') process.kill(process.pid, 'SIGKILL');
    return recordBrowserOutcome.call(this, key, outcome);
  };
  for (const run of runs) {
    await dispatch('start_agent_run', run, { principal, signal });
    for (let shown; shown !== 'waiting' && !(run.prompt.startsWith('wait') && shown?.steps?.length);) {
      const { run: now } = await dispatch('get_agent_run', { projectId: run.projectId, runId: run.requestId, waitSeconds: 1 }, { principal, signal });
      if (now.error) throw new Error(now.error);
      shown = now.status === 'waiting' ? 'waiting' : now.usage.requests === 2 && now;
    }
  }
`);
const killed = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), script], { stdio: ['ignore', 'inherit', 'inherit'] });
assert.deepEqual(await once(killed, 'exit'), [null, 'SIGKILL']);
assert.equal((await itemsOf(doubled!.projectId)).length, 3, 'the edit was applied before the end');

const askedBefore = provider.requests.length;
for (const [prompt, answer] of [['ask for an edit', 'Moved.'], ['ask for a video', 'Bought.'], ['wait for the model', 'Thought.'], ['double a title', 'Doubled.']] as const) {
  scripts.set(prompt, [{ text: answer }]);
}
// As after a restore: a backup has the run, but not its talk with the model.
runRecoveryStore().purgeProject(lost!.projectId);
let service = createHeadlessApi();
await service.start();
try {
  const [{ id: approvalId }] = (await call('list_approvals', { projectId: lost!.projectId })).approvals;
  let over = await read(lost!);
  for (; over.status === 'waiting'; over = await read(lost!)) await delay(50); // Until the service has looked.
  assert.deepEqual([over.status, /restored from a backup. Start a new run/.test(over.error)], ['failed', true], over.error);
  await refused(call('approve_action', { projectId: lost!.projectId, approvalId }), 'conflict', /no longer needed/);

  // Both still wait for the same decision, also after a normal stop, and nothing was sent.
  const [first, second] = [await read(edited!), await read(paid!)];
  assert.deepEqual([first.status, second.status, requestsTo(video).length], ['waiting', 'waiting', 0]);
  await service.close();
  service = createHeadlessApi();
  await service.start();
  assert.deepEqual([(await read(edited!)).waitingFor, (await read(paid!)).waitingFor], [first.waitingFor, second.waitingFor]);
  await call('approve_action', { projectId: edited!.projectId, approvalId: first.waitingFor[0].approvalId });
  await call('approve_action', { projectId: paid!.projectId, approvalId: second.waitingFor[0].approvalId });

  const ended = await Promise.all([edited, paid, thinking, doubled].map((run) => read(run!)));
  assert.deepEqual(ended.map(({ status, answer, error }) => error ?? [status, answer]), [
    ['completed', 'Moved.'], ['completed', 'Bought.'], ['completed', 'Thought.'], ['completed', 'Doubled.'],
  ]);
  assert.equal(requestsTo(video).length, 1);
  assert.equal((await itemsOf(edited!.projectId))[1].startFrame, 90);
  // Once in the project, once in the history of the model, and once among the proposals.
  assert.equal((await itemsOf(doubled!.projectId)).length, 3);
  assert.deepEqual((await call('list_proposals', { projectId: doubled!.projectId })).proposals.map(({ status }: any) => status), ['approved']);
  assert.equal(ended[3].steps.length, 2);
  // Pictures of a call that was cut off go to the model as pictures too.
  const [, cutOff] = buildRunContinuationMessages({
    messages: [], requestState: 'inflight', requestIndex: 1, requestOpBoundary: 0,
    tools: [{ state: 'outcome', requestIndex: 1, opSeq: 1, toolCallId: 'c', name: 'render_frames', success: true, result: { frames: 1, __images: [{ frame: 5, base64: 'QUJDREVG' }] } }],
  } as unknown as RunRecoveryRun, 'Go on.');
  assert.match(JSON.stringify(cutOff), /"type":"file".*QUJDREVG.*"type":"text"/);
  // One more request each. The model has its earlier work, with the result of the call that was cut off.
  assert.equal(provider.requests.length, askedBefore + 4);
  assert.deepEqual(ended.map(({ usage }) => usage.requests), [3, 3, 3, 3]);
  for (const [prompt, known] of [['ask for an edit', /applied/], ['ask for a video', /submitted/], ['double a title', /applied/], ['wait for the model', /item-1/]] as const) {
    const request = provider.requests.slice(askedBefore).find((sent) => promptOf(sent) === prompt)!;
    assert.match(lastResults(request), known);
    assert.match(lastResults(request), /service was restarted/);
  }

  // With a project that is deleted for good its runs go, and what the agent loop kept of them.
  const keys = [paid!, edited!].map(({ runId }) => runRecoveryKeyOf(getRun(runId)!));
  const kept = () => Promise.all(keys.map(async (key) => [(await agentRuns.ids(key.projectId)).length, runRecoveryStore().load(key) !== null]));
  assert.deepEqual(await kept(), [[1, true], [1, true]]);
  await service.close();
  await withAtomicProjectStore((store) => store.writeEntry(DELETED_PROJECTS_KV_KEY, { [paid!.projectId]: 1 }));
  service = createHeadlessApi();
  await service.start();
  assert.deepEqual(await kept(), [[0, false], [1, true]]);
} finally {
  await service.close();
  provider.close();
}
console.log('headless agent-restart.verify: ok');
process.exit(0);
