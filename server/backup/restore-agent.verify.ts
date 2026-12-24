// What agent runs had asked for when a backup was made: after a restore nothing is sent that the original may have
// sent since, no run goes on, and the person hears why. Then the project is deleted, and its records with it.
import { createTestProject, refused, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { type ActionRecord, approveAction, findAction, rejectAction, requestAction, waitForAction } from '../headless/agent-actions.ts';
import { answerQuestion, askQuestion, listQuestions } from '../headless/agent-questions.ts';
import { type AgentRun, agentRuns } from '../headless/agent-run-record.ts';
import { continueAgentRun, readAgentRun } from '../headless/agent-runs.ts';
import { fake, type FakeInput, requestsTo } from '../headless/agent-test-actions.ts';
import { OPERATOR as caller } from '../headless/contract.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { approveProposal, createProposal } from '../headless/proposals.ts';
import { recordStore } from '../headless/records.ts';
import { withAtomicProjectStore } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { checkLibrary } from '../storage/library-check.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { closeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { createBackup } from './create.ts';
import { restoreBackup } from './restore.ts';

const from = join(TEST_ROOT, 'backups');
const { signal } = new AbortController();
const { id: projectId, revision } = await createTestProject();
const { id: otherId, revision: otherRevision } = await createTestProject('Other');
fake.provider = join(TEST_ROOT, 'provider');

const actions = recordStore<ActionRecord>('actions', (value) => value as unknown as ActionRecord);
const request = (tool = 'fake_video', project = { projectId, revision }) => ({
  ...project, runId: 'run-1', toolCallId: randomUUID(), tool, principal: caller, policy: { paid: 'ask', upload: 'ask' } as const,
  input: { provider: fake.provider, prompt: 'A cat', act: 'accept' } satisfies FakeInput,
});
const approve = (id: string) => approveAction(projectId, id, caller, signal);
/** As a service leaves it that dies while it sends the request, before or after the provider has it. */
async function dying(tool: string, hasArrived: boolean): Promise<ActionRecord> {
  const action = await requestAction(request(tool));
  await actions.write({ ...action, status: 'submitting', decidedAt: 1, decidedBy: caller });
  if (hasArrived) appendFileSync(fake.provider, `${action.id}\n`);
  return action;
}

const asked = request();
const pending = await requestAction(asked);
const upload = await requestAction(request('fake_post'));
const arrived = await dying('fake_video', true);
const [lost, blind] = [await dying('fake_video', false), await dying('fake_blind', true)];
const sent = await approve((await requestAction(request())).id);
const rejected = await rejectAction(projectId, (await requestAction(request())).id, caller, 'No');
assert.equal(sent.status, 'submitted');
const question = await askQuestion({ projectId, runId: 'run-1', toolCallId: 'ask', principal: caller, form: { fields: [{ id: 'tone', label: 'Which tone?' }] } });
const edit = await createProposal({
  projectId, expectedRevision: revision, summary: 'Move it', principal: caller, origin: { runId: 'run-1', toolCallId: 'edit' },
  edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }],
});
const [run, paused, ended] = (['running', 'paused', 'completed'] as const).map((status): AgentRun => ({
  id: randomUUID(), projectId, createdAt: 1, status, createdBy: caller, request: { prompt: 'Cut it' }, provider: 'openai', model: 'fake', revision,
  policy: { edits: 'ask', export: 'deny', paid: 'ask', upload: 'ask' }, budget: { maxRequests: 9, maxTokens: 9 }, imageChars: 0,
  usage: { requests: 1, inputTokens: 1, outputTokens: 1, costUsd: null } as AgentRun['usage'], continuations: [],
  steps: [{ toolCallId: 'edit', tool: 'apply_edit', status: status === 'running' ? 'running' : 'done', revision, startedAt: 1 }],
})) as [AgentRun, AgentRun, AgentRun];
for (const one of [run, paused, ended]) await agentRuns.write(one);
const { files } = await createBackup({ to: from, withOriginals: false });
for (const [kind, count] of Object.entries({ actions: 7, questions: 1, proposals: 1, 'proposal-contents': 1, 'agent-runs': 3 })) {
  assert.equal(files.filter(({ path }) => path.startsWith(`headless/${kind}/${projectId}/`)).length, count, kind);
}

// The original goes on: somebody approves what waited. Then it is lost, and the backup takes its place.
assert.equal((await approve(pending.id)).status, 'submitted');
assert.equal((await approveAction(projectId, upload.id, caller, signal)).status, 'submitted');
const requests = requestsTo(fake.provider);
assert.equal(requests.length, 5);
closeSqliteProjectStore();
const report = await restoreBackup({ from, replace: true, keepKeys: false });
assert.deepEqual([report.unfinishedJobs, report.unfinishedRuns, report.withdrawnRequests], [0, 2, 3]);

const service = createHeadlessApi();
await service.start();
// A decision about them cannot be made any more, and the message says what to do first.
for (const { id } of [pending, upload]) {
  const action = (await findAction(projectId, id))!;
  assert.equal(action.status, 'withdrawn');
  assert.match(action.message!, /backup.*account of the provider/);
  for (const decide of [approve, (one: string) => rejectAction(projectId, one, caller)]) await refused(decide(id), 'conflict', /came back with a backup/);
}
// The run would make the same call again if it went on.
assert.equal((await requestAction(asked)).status, 'withdrawn');
// The provider is only asked about what was on its way, also when somebody insists.
for (const [{ id }, status, jobId] of [[arrived, 'submitted', `task-${arrived.id}`], [lost, 'outcome_unknown', undefined], [blind, 'outcome_unknown', undefined]] as const) {
  const action = await waitForAction(projectId, id, signal);
  assert.deepEqual([action.status, action.jobId], [status, jobId]);
  if (!jobId) assert.match(action.message!, /account of the provider/);
  assert.equal((await approve(id)).status, status);
}
assert.deepEqual(await findAction(projectId, sent.id), sent);
assert.deepEqual(await findAction(projectId, rejected.id), rejected);
assert.deepEqual(requestsTo(fake.provider), requests, 'nothing was sent again');
// A new request is a new decision.
assert.equal((await approve((await requestAction(request())).id)).status, 'submitted');
assert.equal(requestsTo(fake.provider).length, requests.length + 1);

assert.deepEqual((await listQuestions(projectId)).map(({ status }) => status), ['withdrawn']);
await refused(answerQuestion(projectId, question.id, { message: 'Calm' }, caller), 'conflict', /has ended/);
for (const { id } of [run, paused]) {
  const restored = await readAgentRun(projectId, id, 5_000, signal);
  assert.equal(restored.status, 'failed');
  assert.match(String(restored.error), /backup.*start a new run/);
  assert.notEqual((restored.steps as AgentRun['steps'])[0]!.status, 'running');
  await refused(continueAgentRun({ projectId, runId: id, requestId: randomUUID(), message: 'Go on' }, caller), 'conflict', /./);
}
assert.deepEqual(await agentRuns.read(projectId, ended.id), ended);
// An edit costs nothing and only counts in this library, so it can still be approved.
assert.equal((await approveProposal(projectId, edit.id, caller)).proposal.status, 'approved');
assert.deepEqual((await checkLibrary())!.problems, []);
await service.close();

// Deleting a project removes what its runs asked for. Others keep theirs.
{
  const kept = await requestAction(request('fake_video', { projectId: otherId, revision: otherRevision }));
  await withAtomicProjectStore((store) => store.writeEntry(DELETED_PROJECTS_KV_KEY, { [projectId]: 1 }));
  const next = createHeadlessApi();
  await next.start();
  await next.close();
  const folder = (kind: string, project: string) => join(runtimeProfile().rootDir, 'headless', kind, project);
  for (const kind of ['actions', 'questions', 'proposals', 'proposal-contents', 'agent-runs']) assert(!existsSync(folder(kind, projectId)), kind);
  assert(existsSync(join(folder('actions', otherId), `${kept.id}.json`)));
}

console.log('restore-agent.verify: ok');
