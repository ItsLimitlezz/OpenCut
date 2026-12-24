// A paid video from its request to the media pool, against a provider on this machine that counts what
// it is asked for. Whatever happens, one approval never sends more than one request.
import { contextFor, createTestProject, principal, refused, storeKeyOfPrincipal, TEST_ROOT } from '../test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type KeyName, seedKeystore } from '../../keystore.ts';
import { ffmpegBin } from '../../media-binaries.ts';
import { uploadDir } from '../../media-dir.ts';
import { runtimeProfile } from '../../runtime-profile.ts';
import {
  type ActionRecord, approveAction, externalActions, findAction, requestAction, waitForAction,
} from '../agent-actions.ts';
import { createDispatcher } from '../dispatch.ts';
import { createHeadlessApi } from '../http.ts';
import type { Job } from '../job-record.ts';
import { cancelJob, getJob, listJobs } from '../jobs.ts';
import { generateVideoKind, resolveVideo, type VideoInput } from '../kinds/generate-video.ts';
import { generateVideoTask } from '../kinds/generate-video-task.ts';
import { recordStore } from '../records.ts';
import { OPERATIONS } from '../registry.ts';
import { requireProject } from '../transaction.ts';
import { removeExpiredUploads, uploads } from '../uploads.ts';
import { registerVideoAction } from './video.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const clip = join(TEST_ROOT, 'made.mp4');
execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', '-pix_fmt', 'yuv420p', clip]);

/** What the provider does with a request, and what it then says about the task, the last one again and again. */
interface Plan { readonly post?: 'accept' | 'refuse' | 'fail' | 'lose' | 'hang' | 'kill'; readonly polls?: readonly ('unavailable' | 'running' | 'done' | 'failed' | 'kill')[] }
/** By prompt, which each test chooses anew. */
const plans = new Map<string, { plan: Plan; posts: number; polls: number; body?: Record<string, unknown> }>();
let service: ReturnType<typeof spawn> | undefined;
const killService = () => service!.kill('SIGKILL');
const KEY = 'verify-ofox-key-0123456789';

const provider = createServer(async (req, res) => {
  const reply = (status: number, body: object) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)); };
  if (req.url === '/made.mp4') return void res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(readFileSync(clip));
  assert.equal(req.headers.authorization, `Bearer ${KEY}`);
  if (req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    const task = plans.get(String(body.prompt))!;
    Object.assign(task, { posts: task.posts + 1, body });
    const { post = 'accept' } = task.plan;
    if (post === 'kill') return void killService(); // It has the request, and the service never hears of it.
    if (post === 'lose') return void req.socket.destroy();
    if (post === 'refuse') return reply(400, { error: { message: `No such video. Key ${KEY}` } });
    if (post === 'fail') return reply(502, { error: { message: 'Bad gateway' } });
    if (post === 'accept') reply(200, { id: body.prompt });
    return;
  }
  const task = plans.get(decodeURIComponent(req.url!.split('/').at(-1)!))!;
  const { polls = ['done'] } = task.plan;
  const poll = polls[Math.min(task.polls, polls.length - 1)];
  task.polls += 1;
  if (poll === 'kill') return void killService();
  if (poll === 'unavailable') return reply(503, { error: { message: 'Try later' } });
  if (poll === 'failed') return reply(200, { status: 'failed', error: { message: 'Forbidden content' } });
  reply(200, poll === 'done' ? { status: 'completed', unsigned_urls: [`http://${req.headers.host}/made.mp4`] } : { status: 'in_progress' });
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');

// Without a key for a provider there is no such action.
seedKeystore({ LLM_ANTHROPIC_API_KEY: 'verify-llm-key' });
registerVideoAction();
assert.deepEqual(externalActions(), []);
// In the environment, for the services that are killed below.
Object.assign(process.env, { LLM_OFOX_API_KEY: KEY, LLM_OFOX_BASE_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1` });
for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[name];
seedKeystore({});
registerVideoAction();
assert.deepEqual(externalActions().map(({ name }) => name), ['generate_video']);

const RIGHTS = ['read', 'upload', 'edit', 'review', 'agent'] as const;
const caller = principal(RIGHTS);
await storeKeyOfPrincipal(RIGHTS);
const { id: projectId, revision } = await createTestProject();
const never = new AbortController().signal;

function request(plan: Plan = {}, input: Record<string, unknown> = {}) {
  const prompt = `A cat ${randomUUID()}`;
  const task = { plan, posts: 0, polls: 0 } as typeof plans extends Map<string, infer T> ? T : never;
  plans.set(prompt, task);
  const asked = {
    projectId, revision, runId: randomUUID(), toolCallId: 'call-1', tool: 'generate_video', principal: caller,
    policy: { paid: 'ask', upload: 'deny' } as const, input: { model: 'ofox', prompt, durationSeconds: 5, name: 'Cat', ...input },
  };
  return { asked, task };
}
const approve = ({ id }: Pick<ActionRecord, 'id'>) => approveAction(projectId, id, caller, never);
const jobOf = ({ id }: Pick<ActionRecord, 'id'>) => getJob(projectId, id, 60_000, never);

async function start() {
  const api = createHeadlessApi();
  await api.start();
  return api;
}
let api = await start();

// Bad requests cost nothing: they are refused before anybody is asked.
{
  for (const [input, message] of [
    [{ durationSeconds: 1 }, /between 2 and 30/], [{ ratio: '5:7' }, /does not support ratio/],
    [{ model: 'kling' }, /must be equal to one of/], [{ firstFramePath: '/media/uploads/other.png' }, /additional properties/],
  ] as const) await refused(requestAction(request({}, input).asked), 'invalid_request', message);
  await refused(requestAction({ ...request().asked, policy: { paid: 'deny', upload: 'deny' } }), 'forbidden');
}

// Approved, made, stored and imported. The provider does not always answer, and approving again does nothing.
{
  const { asked, task } = request({ polls: ['unavailable', 'done'] });
  const pending = await requestAction(asked);
  assert.deepEqual([pending.status, pending.estimate.costUsd, task.posts], ['pending', null, 0]);
  assert.match(pending.estimate.note, /5 seconds .* ofox, model bytedance\/seedance-2.0-fast\. The price is not known: /);
  const decisions = await Promise.all([approve(pending), approve(pending)]);
  assert.deepEqual(decisions.map(({ status, jobId }) => [status, jobId]), Array(2).fill(['submitted', pending.id]));
  const { status, output, createdBy } = await jobOf(pending);
  const [upload] = await uploads.list(projectId);
  assert.deepEqual([status, output, createdBy.id], ['completed', { uploadId: pending.id, fileName: 'Cat.mp4', sizeBytes: readFileSync(clip).length }, caller.id]);
  assert.equal(upload!.id, pending.id);
  assert.deepEqual([(await approve(pending)).status, task.posts, task.polls], ['submitted', 1, 2]);
  assert.deepEqual([task.body!.duration, task.body!.model], [5, 'bytedance/seedance-2.0-fast']);

  // It cost money, so it waits for longer than what a client sent.
  await uploads.write({ ...upload!, updatedAt: 1 });
  await removeExpiredUploads();
  const { dispatch } = createDispatcher(OPERATIONS);
  const imported = await dispatch('import_upload', { projectId, uploadId: output!.uploadId, expectedRevision: revision }, contextFor(caller));
  const [asset] = imported.imported as Array<{ id: string; name: string }>;
  const { doc } = await requireProject(projectId);
  assert.match(doc.assets.find(({ id }) => id === asset!.id)!.src, /^\/media\/uploads\/.+\.mp4$/);
  assert(readdirSync(uploadDir()).some((name) => name.endsWith('.mp4')));
  await uploads.write({ ...(await uploads.read(projectId, pending.id))!, updatedAt: 1 });
  await removeExpiredUploads();
  assert.equal(await uploads.read(projectId, pending.id), null);
}
const { revision: latest } = await requireProject(projectId);
const requestNow = (plan: Plan = {}) => {
  const { asked, task } = request(plan);
  return { asked: { ...asked, revision: latest }, task };
};

// The provider turned it down: nothing to pay, and the run hears why. What only a gateway says is no answer.
const unsuccessful = ([
  ['refuse', 'failed', /^The provider refused the request: No such video\. Key \[redacted\]$/, 'provider_refused'],
  ['fail', 'outcome_unknown', /not known whether/, 'submission_unknown'],
  ['lose', 'outcome_unknown', /not known whether/, 'submission_unknown'],
] as const).map(async ([post, status, message, code]) => {
  const { asked, task } = requestNow({ post });
  const action = await approve(await requestAction(asked));
  assert.deepEqual([action.status, (await jobOf(action)).error!.code], [status, code]);
  assert.match(action.message!, message);
  assert.deepEqual([(await approve(action)).status, task.posts], [status, 1]);
});

// Accepted, but the provider could not make it.
unsuccessful.push((async () => {
  const { asked, task } = requestNow({ polls: ['running', 'failed'] });
  const action = await approve(await requestAction(asked));
  const { status, error } = await jobOf(action);
  assert.deepEqual([action.status, status, error!.code, task.posts, task.polls], ['submitted', 'failed', 'video_failed', 1, 2]);
  assert.match(error!.message, /accepted the request as task A cat .*Forbidden content/);
})());
await Promise.all(unsuccessful);
assert(logged.some((line) => /does not know what became of its paid request: .*Bad gateway/.test(line)));

// Other settings since the request would buy something else than what was approved.
{
  const { asked, task } = requestNow();
  const pending = await requestAction(asked);
  seedKeystore({ OFOX_VIDEO_MODEL: 'expensive/model' });
  const { status, message } = await approve(pending);
  assert.deepEqual([status, task.posts], ['failed', 0]);
  assert.match(message!, /settings for this provider have changed/);
  await refused(jobOf(pending), 'not_found');
  // A job that was approved before keeps its model.
  const env = await generateVideoKind.prepare!({ ...(await listJobs(projectId))[0]!, attempt: 1 });
  assert.equal(env.OFOX_VIDEO_MODEL, 'bytedance/seedance-2.0-fast');
  seedKeystore({});
}

// Cancelled while the provider had the request but had not answered: it may cost money.
{
  const { asked, task } = requestNow({ post: 'hang' });
  const { id } = await requestAction(asked);
  const approved = approve({ id });
  while (!task.posts) await new Promise((resolve) => { setTimeout(resolve, 20); });
  await refused(cancelJob(projectId, id, principal(['edit'])), 'forbidden', /"review"/);
  assert.equal((await cancelJob(projectId, id, caller)).status, 'cancelled');
  assert.deepEqual([(await approved).status, task.posts], ['outcome_unknown', 1]);
}

// A normal stop while the video is made. The next service only waits for it.
{
  const { asked, task } = requestNow({ polls: ['running', 'done'] });
  const action = await approve(await requestAction(asked));
  await api.close();
  assert.equal((await jobOf(action)).status, 'queued');
  api = await start();
  const { status, interruptions } = await jobOf(action);
  assert.deepEqual([status, interruptions, task.posts], ['completed', 0, 1]);
}
await api.close();

/** Approve in a service of its own, which the provider kills. */
async function killedDuring(asked: ReturnType<typeof request>['asked']): Promise<void> {
  const file = join(TEST_ROOT, `${randomUUID()}.mts`);
  const from = (path: string) => JSON.stringify(import.meta.resolve(path));
  writeFileSync(file, `
    import { seedKeystore } from ${from('../../keystore.ts')};
    import { approveAction, requestAction } from ${from('../agent-actions.ts')};
    import { registerVideoAction } from ${from('./video.ts')};
    seedKeystore({});
    registerVideoAction();
    const asked = ${JSON.stringify(asked)};
    const { id } = await requestAction(asked);
    await approveAction(asked.projectId, id, asked.principal, new AbortController().signal);
    setInterval(() => {}, 1000);
  `);
  service = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), file], { stdio: ['ignore', 'inherit', 'inherit'] });
  const [, signal] = await once(service, 'exit') as [number | null, string | null];
  assert.equal(signal, 'SIGKILL');
}

// Killed between the request and its answer: nobody knows what became of it, so it is not sent again.
// Killed while the video was made: the next service follows the same task to its end.
for (const [plan, status, jobStatus, code] of [
  [{ post: 'kill' }, 'outcome_unknown', 'failed', 'submission_unknown'],
  [{ polls: ['kill', 'done'] }, 'submitted', 'completed', undefined],
] as const satisfies ReadonlyArray<readonly [Plan, ActionRecord['status'], Job['status'], string | undefined]>) {
  const { asked, task } = requestNow(plan);
  await killedDuring(asked);
  assert.equal(task.posts, 1);
  api = await start();
  const { id } = await requestAction(asked); // The run goes on and makes its call again.
  const job = await jobOf({ id });
  const action = await waitForAction(projectId, id, never);
  assert.deepEqual([action.status, job.status, job.error?.code], [status, jobStatus, code]);
  assert.deepEqual([(await approve(action)).status, task.posts], [status, 1]);
  assert.equal((await uploads.read(projectId, id))?.status, jobStatus === 'completed' ? 'ready' : undefined);
  await api.close();
}

// Killed after the approval was stored and before there was a job.
{
  const { asked, task } = requestNow();
  const { id } = await requestAction(asked);
  await recordStore<ActionRecord>('actions', (value) => value as unknown as ActionRecord)
    .write({ ...(await findAction(projectId, id))!, status: 'submitting' });
  api = await start();
  assert.deepEqual([(await waitForAction(projectId, id, never)).status, task.posts], ['outcome_unknown', 0]);
  await api.close();
}

// Every provider: the job says so before the only request is sent, and only a clear no counts as one.
{
  const inputs: Record<string, [key: KeyName, input?: Partial<VideoInput>]> = {
    seedance2: ['SEEDANCE_API_KEY'], byteplus: ['BYTEPLUS_API_KEY'], kling: ['KLING_API_KEY'], hailuo: ['MINIMAX_API_KEY', { durationSeconds: 6 }],
    'grok-imagine-video': ['LLM_XAI_API_KEY'], ofox: ['LLM_OFOX_API_KEY'], 'agnes-video': ['AGNES_VIDEO_API_KEY'], 'gemini-omni': ['GEMINI_API_KEY'],
    fal: ['FAL_KEY', { falModel: 'seedance-2.0' }],
  };
  seedKeystore(Object.fromEntries(Object.values(inputs).map(([key]) => [key, 'verify-key'])));
  const { fetch } = globalThis;
  let events: string[] = [];
  for (const [model, [, input]] of Object.entries(inputs)) {
    const { request: valid } = resolveVideo({ model: model as VideoInput['model'], prompt: 'A cat', durationSeconds: 5, ...input });
    for (const [answer, code] of [[() => Response.json({}, { status: 400 }), 'provider_refused'], [() => Response.json({}, { status: 503 }), undefined],
      [() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }, undefined]] as const) {
      events = [];
      globalThis.fetch = async (_url, init) => { events.push(init!.method!); return answer(); };
      const error = await generateVideoTask(valid, {
        folder: TEST_ROOT, shared: TEST_ROOT, update() {},
        beforePaidRequest: async () => { events.push('stored'); },
        paidRequestAccepted: async () => { events.push('accepted'); },
      }).then(() => assert.fail(), (reason: Error & { code?: string }) => reason);
      assert.deepEqual([model, error.code, events], [model, code, ['stored', 'POST']], error.message);
    }
  }
  globalThis.fetch = fetch;
}

// The key is only sent to the provider.
const kept = join(runtimeProfile().rootDir, 'headless');
for (const entry of readdirSync(kept, { recursive: true, withFileTypes: true })) {
  if (entry.isFile() && existsSync(join(entry.parentPath, entry.name))) {
    assert(!readFileSync(join(entry.parentPath, entry.name)).includes(KEY), entry.name);
  }
}
provider.close();
provider.closeAllConnections();
assert.deepEqual(logged.filter((line) => !/may not have gone through|job .* (?:failed|does not know)/.test(line)), []);
console.log('headless actions/video.verify: ok');
