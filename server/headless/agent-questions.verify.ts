// Questions of an agent run: they wait for one valid answer, which reaches the run once.
import { contextFor, createTestProject, fillDisk, principal, refused } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { askQuestion, waitForAnswer, withdrawQuestions } from './agent-questions.ts';
import type { JsonObject, Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { approvalOperations } from './operations/approvals.ts';

const dispatcher = createDispatcher(approvalOperations);
const run = (scope: Scope, name: string, args: JsonObject) => (
  dispatcher.dispatch(name, args, contextFor(principal([scope]))) as Promise<Record<string, any>>
);
const agent = principal(['read', 'propose']);
const who = { id: agent.id, name: agent.name };
const { id: projectId } = await createTestProject();
const never = new AbortController().signal;

const FORM = {
  prompt: 'Before I cut this:',
  fields: [
    { id: 'tone', label: 'Which tone?', type: 'single', required: true, options: [{ value: 'calm', label: 'Calm' }, { value: 'fast' }] },
    { id: 'places', label: 'Where will it run?', type: 'multi', options: [{ value: 'tiktok' }, { value: 'youtube' }] },
    { id: 'title', label: 'Any title?' },
  ],
};
const call = (more = {}) => ({ projectId, runId: 'run-1', toolCallId: randomUUID(), form: FORM, principal: agent, ...more });
const answer = async (questionId: string, reply: JsonObject) => (await run('review', 'answer_question', { projectId, questionId, ...reply })).question;
const list = async (more = {}) => (await run('read', 'list_questions', { projectId, ...more })).questions;

// The run waits, somebody answers, and the run goes on with that.
{
  const asked = call();
  const question = await askQuestion(asked);
  assert.deepEqual({ ...question, createdAt: 0 }, {
    id: question.id, projectId, runId: 'run-1', toolCallId: asked.toolCallId, createdAt: 0, createdBy: who, status: 'pending', ...FORM,
  });
  assert.deepEqual(await askQuestion(asked), question, 'the same call is one question');
  assert.deepEqual(await list({ status: 'pending' }), [question]);
  assert.deepEqual(await list({ runId: 'other' }), []);
  let hasAnswer = false;
  const waiting = waitForAnswer(projectId, question.id, never).finally(() => { hasAnswer = true; });
  // What does not fit is refused with the reason, and the question stays open.
  for (const [reply, reason] of [
    [{}, /at least one answer/], [{ answers: {} }, /at least one answer/],
    [{ answers: { mood: 'calm' } }, /no question "mood"/], [{ answers: { places: ['tiktok'] } }, /"tone" needs an answer/],
    [{ answers: { tone: 'loud' } }, /no option "loud"\. Choose from "calm", "fast"/], [{ answers: { tone: ['calm'] } }, /one of its options/],
    [{ answers: { tone: 'calm', places: 'tiktok' } }, /a list of its options/], [{ answers: { tone: 'calm', places: ['tiktok', 'x'] } }, /no option "x"/],
    [{ answers: { tone: 'calm', title: ['a'] } }, /one text/], [{ answers: { tone: ' ' } }, /Invalid arguments/], [{ message: ' ' }, /Invalid arguments/],
    [{ message: 'Hm', answers: { tone: 'loud' } }, /no option "loud"/],
  ] as const) await refused(answer(question.id, reply), 'invalid_request', reason);
  assert.equal(hasAnswer, false);

  const reply = { answers: { tone: 'calm', places: ['youtube', 'tiktok'], title: 'My day' } };
  const answered = await answer(question.id, reply);
  assert.deepEqual([answered.status, answered.answers, answered.answeredBy], ['answered', reply.answers, who]);
  assert(Number.isInteger(answered.answeredAt));
  // The run hears exactly that, also when it asks again after a crash.
  const same = (value: unknown) => assert.deepEqual(JSON.parse(JSON.stringify(value)), JSON.parse(JSON.stringify(answered)));
  same(await waiting);
  same(await askQuestion(asked));
  same(await answer(question.id, reply));
  await refused(answer(question.id, { answers: { tone: 'fast' } }), 'conflict');
  await refused(answer(randomUUID(), reply), 'not_found');
  await refused(askQuestion({ ...asked, form: { fields: [{ id: 'other', label: 'Other?' }] } }), 'conflict');
}

// Whoever cannot choose can say so. Two answers at once: the first counts.
{
  const question = await askQuestion(call());
  const [first, second] = await Promise.allSettled([answer(question.id, { message: 'You decide' }), answer(question.id, { answers: { tone: 'fast' } })]);
  assert.notEqual(first.status, second.status);
  const { message, answers } = await waitForAnswer(projectId, question.id, never);
  assert.deepEqual([message, answers], first.status === 'fulfilled' ? ['You decide', undefined] : [undefined, { tone: 'fast' }]);
}

// A form that nobody could answer is refused with a reason that the model can act on.
for (const [form, reason] of [
  [{}, /required property 'fields'/], [{ fields: [] }, /fewer than 1/], [{ fields: [{ label: 'No id' }] }, /required property 'id'/],
  [{ fields: [{ id: 'a', label: 'Pick', type: 'single' }] }, /"a" is a choice and needs options/],
  [{ fields: [{ id: 'a', label: 'Say', options: [{ value: 'x' }] }] }, /"a" has options/],
  [{ fields: [{ id: 'a', label: 'One' }, { id: 'a', label: 'Two' }] }, /same id/],
  [{ fields: Array.from({ length: 13 }, (_, index) => ({ id: `q${index}`, label: 'More' })) }, /more than 12/],
] as const) await refused(askQuestion(call({ form })), 'invalid_request', reason);

// An answer that cannot be stored is not one.
{
  const log = console.error;
  console.error = () => undefined;
  const question = await askQuestion(call());
  const free = await fillDisk();
  await refused(answer(question.id, { message: 'Yes' }), 'storage_full').finally(free);
  console.error = log;
  assert.equal((await list())[0].status, 'pending');
  assert.equal((await answer(question.id, { message: 'No' })).message, 'No');
}

// Reading is not answering, a run that has ended needs no answer, and waiting ends with its signal.
{
  const question = await askQuestion(call({ runId: 'ended' }));
  for (const scope of ['read', 'edit', 'propose'] as const) {
    await refused(run(scope, 'answer_question', { projectId, questionId: question.id, message: 'Hi' }), 'forbidden');
  }
  const stop = new AbortController();
  const [stopped, waiting] = [stop.signal, never].map((signal) => waitForAnswer(projectId, question.id, signal));
  stop.abort();
  await assert.rejects(stopped!, { name: 'AbortError' });
  await withdrawQuestions(projectId, 'ended');
  assert.equal((await waiting!).status, 'withdrawn');
  await refused(answer(question.id, { message: 'Too late' }), 'conflict');
}
console.log('headless agent-questions.verify: ok');
