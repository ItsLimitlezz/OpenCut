// The service is killed at every step between the request for an external action and the end of it.
// The next one never sends a request again, and finds out what became of it if the provider can tell.
import { createTestProject, principal, storeKeyOfPrincipal, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeProfile } from '../runtime-profile.ts';
import { type ActionRecord, approveAction, findAction, requestAction, waitForAction } from './agent-actions.ts';
import { answerQuestion, askQuestion, waitForAnswer } from './agent-questions.ts';
import { fake, type FakeInput, requestsTo } from './agent-test-actions.ts';
import { createHeadlessApi } from './http.ts';
import { createProposal, listProposals } from './proposals.ts';
import { recordStore } from './records.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const caller = principal(['read', 'propose', 'review', 'agent']);
await storeKeyOfPrincipal(caller.scopes);
const { id: projectId, revision } = await createTestProject();
const never = new AbortController().signal;

function request(act: FakeInput['act'], tool = 'fake_video') {
  return {
    projectId, revision, runId: randomUUID(), toolCallId: 'call-1', tool, principal: caller, policy: { paid: 'ask', upload: 'ask' } as const,
    input: { provider: join(TEST_ROOT, randomUUID()), prompt: 'A cat', act } satisfies FakeInput,
  };
}
type Request = ReturnType<typeof request>;

/** Run `code` in a service of its own that is killed, by itself or at the end of the code. */
async function killedDuring(asked: Request, code: string): Promise<void> {
  const service = join(TEST_ROOT, `${randomUUID()}.mts`);
  writeFileSync(service, `
    import ${JSON.stringify(import.meta.resolve('./agent-test-actions.ts'))}; // tsx drops an import whose names are not used.
    import { fake } from ${JSON.stringify(import.meta.resolve('./agent-test-actions.ts'))};
    import { approveAction, recoverActions, requestAction } from ${JSON.stringify(import.meta.resolve('./agent-actions.ts'))};
    const asked = ${JSON.stringify(asked)};
    const caller = asked.principal;
    const { signal } = new AbortController();
    ${code}
    process.kill(process.pid, 'SIGKILL');
  `);
  const running = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), service], { stdio: ['ignore', 'inherit', 'inherit'] });
  const [, signal] = await once(running, 'exit') as [number | null, string | null];
  assert.equal(signal, 'SIGKILL');
}

const REQUEST = 'const { id } = await requestAction(asked);';
const APPROVE = `${REQUEST} await approveAction(asked.projectId, id, caller, signal);`;

/** What the next service makes of it, and how often the request was sent in the end. */
async function recovered(asked: Request, then: (action: ActionRecord) => Promise<ActionRecord>): Promise<readonly [ActionRecord, number]> {
  fake.provider = asked.input.provider;
  const service = createHeadlessApi();
  await service.start();
  try {
    // The run goes on and makes its call again.
    const action = await then(await requestAction(asked));
    assert.deepEqual(await approveAction(projectId, action.id, caller, never).then(({ status }) => status, () => 'refused'), action.status);
    return [action, requestsTo(asked.input.provider).length];
  } finally {
    await service.close();
  }
}
const outcome = ({ id }: ActionRecord) => waitForAction(projectId, id, never);

// Requested, but nobody has decided: it still waits, and can be approved now.
{
  const asked = request('accept');
  await killedDuring(asked, REQUEST);
  const [action, sent] = await recovered(asked, async ({ id, status }) => {
    assert.deepEqual([status, requestsTo(asked.input.provider).length], ['pending', 0]);
    return approveAction(projectId, id, caller, never);
  });
  assert.deepEqual([action.status, sent], ['submitted', 1]);
}

// Approved, but killed right before it was sent: nobody can be sure of that, so it is not sent.
{
  const asked = request('die-before');
  await killedDuring(asked, APPROVE);
  const [action, sent] = await recovered(asked, outcome);
  assert.deepEqual([action.status, sent], ['outcome_unknown', 0]);
}

// The provider has it, but killed before that was stored. With a lookup it is found.
for (const [tool, status, jobId] of [['fake_video', 'submitted', true], ['fake_blind', 'outcome_unknown', false]] as const) {
  const asked = request('die-after', tool);
  await killedDuring(asked, APPROVE);
  const [action, sent] = await recovered(asked, outcome);
  assert.deepEqual([action.status, action.jobId, sent], [status, jobId ? `task-${action.id}` : undefined, 1]);
}

// Killed again while the next service was still looking for it.
{
  const asked = request('die-after');
  await killedDuring(asked, APPROVE);
  await killedDuring(asked, `
    Object.assign(fake, { provider: asked.input.provider, lookup: 'die' });
    await recoverActions();
    await new Promise((resolve) => { setTimeout(resolve, 60_000); });
  `);
  const [action, sent] = await recovered(asked, outcome);
  assert.deepEqual([action.status, sent], ['submitted', 1]);
}

// Stored completely: nobody asks the provider again.
{
  const asked = request('accept');
  await killedDuring(asked, APPROVE);
  const { lookups } = fake;
  const [action, sent] = await recovered(asked, outcome);
  assert.deepEqual([action.status, sent, fake.lookups], ['submitted', 1, lookups]);
}

// A provider that does not answer the lookup does not keep the service from starting or stopping, and the
// request stays open for the next one. An action that this version does not know has an unknown outcome.
{
  const asked = request('die-after');
  await killedDuring(asked, APPROVE);
  const service = createHeadlessApi();
  fake.lookup = 'hang';
  await service.start();
  const { id } = await requestAction(asked);
  await service.close();
  assert(fake.aborted);
  fake.lookup = 'answer';
  const actions = recordStore<ActionRecord>('actions', (value) => value as unknown as ActionRecord);
  assert.equal((await actions.read(projectId, id))!.status, 'submitting');
  await actions.write({ ...(await findAction(projectId, id))!, tool: 'from_the_future' });
  const [action, sent] = await recovered({ ...asked, tool: 'from_the_future' }, outcome);
  assert.deepEqual([action.status, sent], ['outcome_unknown', 1]);
}

// A service that cannot start because of its records leaves nothing running: another may use the library then.
for (const kind of ['actions', 'agent-runs']) {
  const unreadable = join(runtimeProfile().rootDir, 'headless', kind, projectId, `${randomUUID()}.json`);
  mkdirSync(unreadable, { recursive: true });
  const { setInterval } = globalThis;
  let timers = 0;
  globalThis.setInterval = ((...timer: Parameters<typeof setInterval>) => {
    timers += 1;
    return setInterval(...timer);
  }) as typeof setInterval;
  await assert.rejects(createHeadlessApi().start(), { code: 'EISDIR' });
  globalThis.setInterval = setInterval;
  rmdirSync(unreadable);
  assert.equal(timers, 0);
}

// Killed while a run waited for an answer or for the approval of an edit: both are still there, once.
{
  const { runId, principal: asker } = request('accept');
  const question = { projectId, runId, toolCallId: 'call-1', principal: asker, form: { fields: [{ id: 'tone', label: 'Which tone?' }] } };
  const edit = {
    projectId, expectedRevision: revision, summary: 'Move it', principal: asker, origin: { runId, toolCallId: 'call-2' },
    edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }],
  };
  await killedDuring(request('accept'), `
    const { askQuestion } = await import(${JSON.stringify(import.meta.resolve('./agent-questions.ts'))});
    const { createProposal } = await import(${JSON.stringify(import.meta.resolve('./proposals.ts'))});
    await askQuestion(${JSON.stringify(question)});
    await createProposal(${JSON.stringify(edit)});
  `);
  const service = createHeadlessApi();
  await service.start();
  const asked = await askQuestion(question);
  assert.equal(asked.status, 'pending');
  const waiting = waitForAnswer(projectId, asked.id, never);
  await answerQuestion(projectId, asked.id, { answers: { tone: 'Calm' } }, caller);
  assert.deepEqual((await waiting).answers, { tone: 'Calm' });
  const questions = recordStore('questions', () => null);
  assert.equal((await questions.ids(projectId)).length, 1);
  assert.equal((await createProposal(edit)).status, 'pending');
  assert.equal((await listProposals(projectId)).length, 1);
  await service.close();
}

assert.deepEqual(logged.filter((line) => !/could not find out what became|could not start: .*EISDIR/.test(line)), []);
console.log('headless agent-recovery.verify: ok');
