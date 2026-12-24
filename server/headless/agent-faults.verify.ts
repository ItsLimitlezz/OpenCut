// What goes wrong around a run of the built-in agent: records that cannot be stored, a project that
// changes or is deleted in the middle of the work, an answer that breaks off, and too many runs at once.
import { contextFor, createTestProject, principal, storeKeyOfPrincipal, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { seedKeystore } from '../keystore.ts';
import { getStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { type AgentRun, agentRuns } from './agent-run-record.ts';
import { tidyAgentRuns } from './agent-runs.ts';
import { lastResults, startFakeProvider } from './agent-test-provider.ts';
import { type JsonObject, SCOPES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { replaceStillRenderer } from './frames.ts';
import { createHeadlessApi } from './http.ts';
import { removeRecordsOf } from './records.ts';
import { OPERATIONS } from './registry.ts';

const provider = await startFakeProvider();
const { script, requests } = provider;
seedKeystore(provider.settings);
await storeKeyOfPrincipal(SCOPES);
const dispatcher = createDispatcher(OPERATIONS);
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, contextFor(principal(SCOPES))) as Promise<Record<string, any>>;

const { id: projectId } = await createTestProject();
const start = async (project = projectId) => (
  await call('start_agent_run', { projectId: project, requestId: randomUUID(), prompt: 'Go.', policy: { edits: 'apply' } })).run;
const waitFor = async (runId: string) => (await call('get_agent_run', { projectId, runId, waitSeconds: 30 })).run;
const goOn = async (runId: string) => {
  await call('continue_agent_run', { projectId, runId, requestId: randomUUID(), message: 'Go on.' });
  return waitFor(runId);
};
const itemsOf = async () => ((await getStoredEntry(`project:${projectId}`)).value as any).timelines[0].items;
const READ = { name: 'read_timeline', args: {} };
const edit = (tool: string, args: JsonObject) => ({ name: 'apply_edit', args: { edits: [{ tool, args }], summary: 'Change it' } });
const DOUBLE = edit('duplicate_item', { itemId: 'item-1' });

/** The disk is full for the first record of a run that `isRefused` picks. */
function refuseOnce(isRefused: (run: AgentRun) => boolean): void {
  const store = agentRuns as { write: typeof agentRuns.write };
  const { write } = store;
  store.write = async (run) => {
    if (!isRefused(run)) return write(run);
    store.write = write;
    throw Object.assign(new Error(`ENOSPC: no space left on device, open '${TEST_ROOT}'`), { code: 'ENOSPC' });
  };
}

const service = createHeadlessApi();
await service.start();
try {
  // The edit is in the project, but not in the record of the run. The model must not hear that it failed,
  // or it would edit again. The run pauses, and going on finds the edit.
  refuseOnce(({ steps }) => steps.at(-1)?.tool === 'apply_edit' && steps.at(-1)?.status === 'done');
  script.push({ calls: [READ] }, { calls: [DOUBLE] }, { text: 'Doubled.' });
  let run = await waitFor((await start()).id);
  assert.deepEqual([run.status, (await itemsOf()).length], ['paused', 3], run.error);
  assert.match(run.error, /^The server ran out of disk space/);
  run = await goOn(run.id);
  assert.deepEqual([run.status, run.steps.length, (await itemsOf()).length], ['completed', 2, 3], run.error);
  assert.match(lastResults(requests.at(-1)!), /applied/);

  // A request that cannot be counted is not made, and nobody learns where the service keeps its files.
  refuseOnce(({ usage }) => usage.requests === 2);
  script.push({ calls: [READ] }, { text: 'Done.' });
  let made = requests.length;
  run = await waitFor((await start()).id);
  assert.deepEqual([run.status, requests.length - made], ['paused', 1]);
  assert.match(run.error, /^The server ran out of disk space/);
  assert.equal((await goOn(run.id)).status, 'completed');

  // The answer breaks off with an edit in it. The next try gets it done once.
  script.push({ calls: [READ] }, { calls: [DOUBLE], broken: true }, { calls: [DOUBLE] }, { text: 'Doubled.' });
  made = requests.length;
  run = await waitFor((await start()).id);
  assert.deepEqual([run.status, requests.length - made, (await itemsOf()).length], ['completed', 4, 4], run.error);

  // Somebody else edits. An edit that the model sends together with a new look was made without seeing that.
  const move = edit('move_item', { itemId: 'item-1', startFrame: 400 });
  const previous = replaceStillRenderer(async ({ frames }) => {
    await delay(500); // The edit waits for this, the look does not.
    return frames.map((frame) => ({ frame, base64: 'QUJD' }));
  });
  script.push({ calls: [READ] }, { calls: [{ name: 'ask_followup_questions', args: { fields: [{ id: 'go', label: 'Go?' }] } }] },
    { calls: [{ name: 'render_frames', args: { frames: [1] } }, READ, move] }, { calls: [move] }, { text: 'Moved.' });
  run = await waitFor((await start()).id);
  const { revision } = await call('read_timeline', { projectId });
  await call('apply_edit', { projectId, expectedRevision: revision, edits: edit('move_item', { itemId: 'item-1', startFrame: 300 }).args.edits });
  await call('answer_question', { projectId, questionId: run.waitingFor[0].questionId, message: 'Yes' });
  run = await waitFor(run.id);
  replaceStillRenderer(previous);
  assert.deepEqual(run.steps.slice(-2).map(({ tool, status }: any) => [tool, status]), [['apply_edit', 'failed'], ['apply_edit', 'done']]);
  assert.match(run.steps.at(-2).error, /^stale_revision/);

  // The model gets a page that it can read as a whole, so that nextOffset skips nothing.
  const { id: long } = await createTestProject('Long', 60);
  script.push({ calls: [READ] }, { text: 'Long.' });
  await call('get_agent_run', { projectId: long, runId: (await start(long)).id, waitSeconds: 30 });
  const [{ content }] = requests.at(-1)!.messages.slice(-1);
  const page = JSON.parse(content);
  assert.deepEqual([page.items.length, page.nextOffset, page.truncatedForModel], [20, 20, undefined]);
  assert.equal(script.length, 0);

  // Only ten at once, also if they come together. When their project is deleted for good, they stop and nothing of them stays.
  const { id: crowded } = await createTestProject('Crowded');
  script.push(...Array.from({ length: 10 }, () => ({ hang: true as const })));
  const started = await Promise.allSettled(Array.from({ length: 12 }, () => start(crowded)));
  assert.deepEqual(started.filter(({ status }) => status === 'rejected').map((refusal) => (refusal as PromiseRejectedResult).reason.code), ['conflict', 'conflict']);
  while (script.length) await delay(20);
  await withAtomicProjectStore((store) => store.writeEntry(DELETED_PROJECTS_KV_KEY, { [crowded]: 1 }));
  await tidyAgentRuns([crowded]);
  await removeRecordsOf([crowded]);
  await delay(500); // An unhandled rejection or a late record would come now.
  assert.deepEqual(await agentRuns.projectIds().then((ids) => ids.includes(crowded)), false);
} finally {
  await service.close();
  provider.close();
}
console.log('headless agent-faults.verify: ok');
process.exit(0);
