// What the page makes of an update: the server goes away in the middle, comes back with the helper not yet
// there, and only then it is clear whether the new version runs.
import assert from 'node:assert/strict';
import type { ServerUpdate } from '../../shared/hosted-editor';
import { askForUpdate, loadUpdate, updateState } from './serverUpdate';

const version = (letter: string) => ({ commit: letter.repeat(40), date: '2026-12-26T21:36:42+00:00' });
const IDLE: ServerUpdate = {
  helper: true, phase: 'idle', installed: version('a'), latest: version('b'), count: 1, titles: ['One'], building: false, error: null, detail: [], jobs: 0,
};
const UPDATING: ServerUpdate = { ...IDLE, phase: 'updating' };
const AWAY: ServerUpdate = { ...IDLE, helper: false, installed: null, latest: null };
const DONE: ServerUpdate = { ...IDLE, installed: version('b'), latest: null };

type Answer = ServerUpdate | 'offline' | 502 | { status: number; body: object };
let answers: Answer[] = [];
const sent: string[] = [];
globalThis.fetch = (async (_path: string, init?: RequestInit) => {
  sent.push(init?.method === 'POST' ? JSON.parse(String(init.body)).action : 'read');
  const answer = answers.shift();
  assert(answer, 'it asked once more than expected');
  if (answer === 'offline') throw new TypeError('Failed to fetch');
  if (answer === 502) return new Response('<html>Bad gateway</html>', { status: 502 });
  return 'body' in answer ? Response.json(answer.body, { status: answer.status }) : Response.json(answer);
}) as typeof fetch;
// Every pause ends at once. The limit for an answer is another kind of timer.
globalThis.setTimeout = ((run: () => void) => setImmediate(run)) as unknown as typeof setTimeout;
const settled = async () => { for (let left = 200; left; left -= 1) await new Promise((resolve) => { setImmediate(resolve); }); };

async function run(given: Answer[], start: () => Promise<void>) {
  answers = given;
  sent.length = 0;
  await start();
  const first = updateState();
  await settled();
  assert.equal(answers.length, 0, 'it stopped asking too early');
  return { first, last: updateState() };
}

await run([IDLE], loadUpdate);
assert.deepEqual(updateState(), { status: IDLE, from: null, result: null, error: null });

const works = await run([UPDATING, UPDATING, 'offline', 502, AWAY, DONE], () => askForUpdate('update'));
assert.equal(works.first.from, IDLE.installed!.commit);
assert.deepEqual(works.last, { status: DONE, from: null, result: 'done', error: null });
assert.deepEqual(sent, ['update', 'read', 'read', 'read', 'read', 'read']);

const failed: ServerUpdate = { ...IDLE, error: 'failed', detail: ['last words'] };
assert.deepEqual((await run([UPDATING, 502, AWAY, failed], () => askForUpdate('update'))).last, { status: failed, from: null, result: null, error: null });

// Somebody opens the page in the middle of it.
assert.equal((await run([UPDATING, 'offline', DONE], loadUpdate)).last.result, 'done');

// To look for a new version is no update, and an error in it is one.
assert.deepEqual((await run([{ ...IDLE, phase: 'checking' }, IDLE], () => askForUpdate('check'))).last, { status: IDLE, from: null, result: null, error: null });
const lost = (await run([{ ...IDLE, phase: 'checking' }, 'offline'], () => askForUpdate('check'))).last;
assert(lost.error && lost.from === null);
const refused = await run([{ status: 503, body: { code: 'unavailable', error: 'Nothing carries out updates.' } }], () => askForUpdate('update'));
assert.deepEqual([refused.last.error, refused.last.from], ['Nothing carries out updates.', null]);

console.log('serverUpdate.verify: ok');
