// What the supervisor does with jobs, for all kinds. Everything is real except the worker: the fake
// one finishes, fails or dies when it is told to. job-runner.verify.ts has the real one.
import { contextFor, createTestProject, fillDisk, principal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, existsSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { createExportFailure } from '../../src/export/exportFailure.ts';
import { openArtifact } from './artifacts.ts';
import { ApiError, type JsonObject, type Scope } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { JOB_KINDS, type JobKind } from './job-kinds.ts';
import { type FrozenInput, inputPath, inputStore, type Job, jobFolder, jobStore, type TaskError, writeResult } from './job-record.ts';
import type { Attempt } from './job-runner.ts';
import { recoverJobs, replaceAttemptRunner, resumeJobs, stopJobs } from './jobs.ts';
import { exportKind, outputFile } from './kinds/export.ts';
import { jobOperations } from './operations/jobs.ts';
import { applyEdit } from './transaction.ts';

const caller = principal(['read', 'export', 'edit']);
const dispatcher = createDispatcher(jobOperations);
const call = (name: string, args: JsonObject, signal?: AbortSignal) => dispatcher.dispatch(name, args, contextFor(caller, signal));
const job = async (name: string, args: JsonObject, signal?: AbortSignal) => (await call(name, args, signal)).job as Job;
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

interface Render extends Pick<Attempt, 'env' | 'folder'> {
  readonly input: FrozenInput['input'];
  readonly file: string;
  update: Attempt['onProgress'];
  complete(): Promise<void>;
  fail(error: TaskError): Promise<void>;
  die(): void;
  /** Ignores the order to stop, like a process that hangs in the kernel. */
  deaf: boolean;
}
const renders = new Map<string, Render>();
replaceAttemptRunner(({ job: { id, ...running }, env, folder, signal, onProgress }) => new Promise((resolve) => {
  const file = outputFile(folder, 'h264');
  const render: Render = {
    input: (JSON.parse(readFileSync(inputPath({ id, ...running }), 'utf8')) as FrozenInput).input,
    file, folder, env, update: onProgress, deaf: false,
    async complete() {
      if (!existsSync(file)) writeFileSync(file, `video of ${id}`);
      await writeResult(folder, { result: { codec: 'h264' } });
      resolve({ exit: 'exit code 0' });
    },
    async fail(error) {
      await writeResult(folder, { error });
      resolve({ exit: 'exit code 0' });
    },
    die: () => resolve({ exit: 'SIGKILL' }),
  };
  signal.addEventListener('abort', () => { if (!render.deaf) render.die(); });
  renders.set(id, render);
}));
// The bundle stands ready, so that nothing has to be built.
process.env.CC_REMOTION_BUNDLE = 'prebuilt';
/** Runs before the export is accepted. */
let accepting: (signal: AbortSignal) => Promise<unknown> = async () => {};
/** Runs when it is, before that is stored. */
let accepted: () => unknown = () => {};
(JOB_KINDS as Map<string, JobKind>).set('export', {
  ...JOB_KINDS.get('export')!,
  async accept(args, signal) {
    await accepting(signal);
    signal.throwIfAborted();
    const job = await exportKind.accept(args as Parameters<typeof exportKind.accept>[0], signal);
    accepted();
    return job as unknown as Awaited<ReturnType<JobKind['accept']>>;
  },
});

async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (const began = Date.now(); Date.now() - began < 30_000;) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw new Error('waited too long');
}
/** The attempt that runs now, once it does. */
const rendering = async (id: string) => {
  const render = await until(() => renders.get(id));
  renders.delete(id);
  return render;
};
const finished = (projectId: string, jobId: string) => job('get_job', { projectId, jobId, waitSeconds: 20 });
/** Ended, and also tidied up. */
const cleared = (id: string) => until(() => !existsSync(inputPath({ projectId, id })));
const { id: projectId, revision } = await createTestProject();
const start = (args: JsonObject = {}) => job('start_export', { projectId, ...args });

// A job shows live progress, and becomes a completed job with a complete artifact.
{
  const queued = await start({ name: 'First cut', expectedRevision: revision });
  assert.deepEqual({ ...queued, id: '', createdAt: 0 }, {
    id: '', createdAt: 0, projectId, kind: 'export', status: 'queued', revision, timelineId: queued.timelineId, format: 'video',
    name: 'First cut.mp4', createdBy: { id: caller.id, name: caller.name }, progress: 0, totalFrames: 60, attempt: 0, interruptions: 0,
  });
  const { update, complete, file } = await rendering(queued.id);
  // A new phase is stored at once. Not each frame, which would keep the disk busy.
  update({ phase: 'rendering', progress: 0.25, totalFrames: 60 });
  const saved = await until(async () => {
    const record = await jobStore.read(projectId, queued.id);
    return record?.phase === 'rendering' && record;
  });
  update({ phase: 'rendering', progress: 0.5, processedFrames: 30, totalFrames: 60 });
  const running = await job('get_job', { projectId, jobId: queued.id });
  assert.deepEqual([running.status, running.phase, running.progress, running.processedFrames, running.attempt], ['running', 'rendering', 0.5, 30, 1]);
  assert(!['request', 'tempDir', 'cancelRequested', 'paid'].some((name) => name in running), 'the service keeps these to itself');
  await delay(100);
  const { status, progress } = (await jobStore.read(projectId, queued.id))!;
  assert.deepEqual([status, progress], ['running', 0.25]);

  const waiting = finished(projectId, queued.id);
  const before = Date.now();
  await complete();
  const done = await waiting;
  assert(Date.now() - before < 5000, 'waiting ends with the job, not with the time');
  assert.equal(done.status, 'completed');
  assert.equal(done.progress, 1);
  assert.equal(done.processedFrames, 60);
  assert.equal(done.phase, undefined);
  assert(done.startedAt! >= done.createdAt && done.finishedAt! >= done.startedAt!);
  const { artifact, path } = await openArtifact(projectId, done.artifactId!);
  assert.deepEqual([artifact.jobId, artifact.revision, artifact.name], [done.id, revision, 'First cut.mp4']);
  assert.equal(readFileSync(path, 'utf8'), `video of ${done.id}`);
  await cleared(done.id);
  assert.deepEqual([existsSync(file), existsSync(saved.tempDir!), existsSync(jobFolder(done))], [false, false, false], 'the work is removed');
  assert.deepEqual(await job('get_job', { projectId, jobId: done.id }), done, 'the stored record says the same');
  assert.deepEqual(await job('cancel_job', { projectId, jobId: done.id }), done, 'a finished job stays as it is');
}

// The export shows the project as it was, also in a second attempt after an edit.
{
  const { id, revision: first } = await createTestProject();
  const queued = await job('start_export', { projectId: id });
  const { die, env, update, folder } = await rendering(queued.id);
  assert.equal(env.OPENCHATCUT_RENDER_CONCURRENCY, undefined);
  update({ phase: 'rendering', progress: 0.5, processedFrames: 30 });
  await applyEdit({ projectId: id, expectedRevision: first, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 300 } }], principal: caller });
  die();
  const { input, complete, env: careful, folder: second } = await rendering(queued.id);
  const current = await job('get_job', { projectId: id, jobId: queued.id });
  assert.deepEqual(
    [current.revision, current.status, current.attempt, current.interruptions, current.progress, current.processedFrames, current.phase],
    [first, 'running', 2, 1, 0, undefined, undefined],
  );
  assert.equal(careful.OPENCHATCUT_RENDER_CONCURRENCY, '1', 'it may have run out of memory');
  assert(second !== folder && !existsSync(folder));
  assert.equal((input.project as ProjectDoc).timelines[0]!.items[1]!.startFrame, 30);
  await refused(job('start_export', { projectId: id, expectedRevision: first }), 'stale_revision');
  await complete();
  assert.equal((await finished(id, queued.id)).status, 'completed');
}

// A worker that always dies does not run forever.
{
  const { id } = await start();
  for (let attempt = 1; attempt <= 3; attempt += 1) (await rendering(id)).die();
  const { status, error, attempt, interruptions } = await finished(projectId, id);
  assert.deepEqual([status, error!.code, error!.retryable, attempt, interruptions], ['failed', 'interrupted_repeatedly', false, 3, 3]);
}

// One requestId is one job, however often and however simultaneously it is sent.
{
  const requestId = randomUUID();
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  accepting = () => gate;
  const together = [start({ requestId, name: 'same' }), start({ name: 'same', requestId })];
  const different = start({ requestId, name: 'different' });
  await refused(different, 'conflict');
  open();
  const [one, two] = await Promise.all(together);
  accepting = async () => {};
  assert.equal(one!.id, requestId);
  assert.equal(two!.id, requestId);
  const { id: other } = await createTestProject('Other');
  await refused(job('start_export', { projectId: other, requestId, name: 'same' }), 'conflict');
  await refused(call('get_job', { projectId: other, jobId: requestId }), 'not_found');
  await (await rendering(requestId)).complete();
  const done = await finished(projectId, requestId);
  assert.deepEqual(await start({ requestId, name: 'same' }), done, 'also after it has finished');
  await refused(start({ requestId }), 'conflict');
  assert.equal(((await call('list_jobs', { projectId })).jobs as Job[]).filter(({ id }) => id === requestId).length, 1);
}

// What is refused is answered at once, leaves nothing behind and does not use up the requestId.
{
  const requestId = randomUUID();
  accepting = async () => { throw new ApiError('storage_full', 'Not enough free disk space.'); };
  await refused(start({ requestId }), 'storage_full', /disk space/);
  accepting = async () => {};
  const free = await fillDisk();
  await refused(start({ requestId }), 'storage_full');
  free();
  assert(!existsSync(inputPath({ projectId, id: requestId })));
  await refused(call('get_job', { projectId, jobId: requestId }), 'not_found');
  await refused(start({ timelineId: 'nope' }), 'not_found');
  const { id: empty } = await createTestProject('Empty', 0);
  await refused(job('start_export', { projectId: empty }), 'export_rejected', /empty/);
  for (const wrong of [{ codec: 'av1' }, { fps: 23 }, { resolution: '8k' }, { requestId: '00000000-0000-0000-0000-000000000000' }]) {
    await refused(start(wrong), 'invalid_request');
  }
  await start({ requestId });
  await (await rendering(requestId)).complete();
  assert.equal((await finished(projectId, requestId)).status, 'completed');

  // The disk fails when the record of the job is already there.
  const again = randomUUID();
  const { ino } = statSync(jobStore.directory(projectId));
  const repaired = await fillDisk((file) => file.ino === ino);
  await refused(start({ requestId: again }), 'storage_full');
  repaired();
  await start({ requestId: again });
  await (await rendering(again)).complete();
  assert.equal((await finished(projectId, again)).status, 'completed');
}

// A slow disk does not let an old state replace a newer one.
{
  const { id } = await start();
  const { update, complete } = await rendering(id);
  const { promise: gate, resolve: open } = Promise.withResolvers<false>();
  let writes = 0;
  const normal = await fillDisk(() => (writes++ ? false : gate));
  update({ phase: 'rendering', progress: 0.25 });
  await until(() => writes);
  update({ phase: 'finalizing', progress: 0.9 });
  await delay(200);
  open(false);
  await delay(200);
  normal();
  assert.equal((await jobStore.read(projectId, id))!.phase, 'finalizing');
  await complete();
  await finished(projectId, id);
}

// A render that fails later is a failed job with a reason a person can read, without host paths.
{
  const failed = await start();
  await (await rendering(failed.id)).fail({ message: '', failure: createExportFailure({
    stage: 'render', code: 'export_render_failed', retryable: true, message: `Cannot decode ${TEST_ROOT}/library/a b/clip.mp4\n    at x`,
  }) });
  const { status, error, artifactId, startedAt, attempt } = await finished(projectId, failed.id);
  assert.deepEqual({ status, error, artifactId, attempt }, {
    status: 'failed',
    error: { code: 'export_render_failed', message: 'Cannot decode …/a b/clip.mp4', retryable: true },
    artifactId: undefined,
    attempt: 1,
  });
  assert(startedAt);

  // The render ended but its file cannot be stored. It does not stay behind.
  const { id: blocked } = await createTestProject('Blocked');
  const lost = await job('start_export', { projectId: blocked });
  const { complete, file } = await rendering(lost.id);
  const free = await fillDisk(({ size }) => size === `video of ${lost.id}`.length);
  await complete();
  const { status: lostStatus, error: lostError } = await finished(blocked, lost.id);
  free();
  assert.equal(lostStatus, 'failed');
  assert.equal(lostError!.code, 'artifact_not_stored');
  assert(!lostError!.message.includes('/'));
  await until(() => !existsSync(file));
}

// Waiting ends when the time is up or the caller goes away; the job goes on.
{
  const { id } = await start();
  const { complete } = await rendering(id);
  const began = Date.now();
  assert.equal((await job('get_job', { projectId, jobId: id, waitSeconds: 1 })).status, 'running');
  assert(Date.now() - began >= 990);
  const caller = new AbortController();
  const waiting = job('get_job', { projectId, jobId: id, waitSeconds: 55 }, caller.signal);
  const left = Date.now();
  caller.abort();
  assert.equal((await waiting).status, 'running');
  assert(Date.now() - left < 5000);
  await complete();
  await finished(projectId, id);
}

// Cancelling waits for the render to stop. A full queue refuses more, but still repeats known requests.
const { id: busy } = await createTestProject('Busy');
{
  const request = { projectId: busy, requestId: randomUUID() };
  const jobs = await Promise.all([request, ...Array.from({ length: 19 }, () => ({ projectId: busy }))].map((args) => job('start_export', args)));
  await refused(job('start_export', { projectId: busy }), 'conflict');
  await job('cancel_job', { projectId, jobId: (await start()).id }); // Another project still has room.
  assert.equal((await job('start_export', request)).id, request.requestId);
  const { jobs: firstPage, nextOffset } = await call('list_jobs', { projectId: busy, limit: 15 }) as { jobs: Job[]; nextOffset: number };
  assert.equal(firstPage.length, 15);
  assert.equal(nextOffset, 15);

  const free = await fillDisk();
  const cancelled = await Promise.all(jobs.map(({ id }) => job('cancel_job', { projectId: busy, jobId: id })));
  free();
  for (const { status, error, artifactId } of cancelled) {
    assert.deepEqual({ status, error, artifactId }, { status: 'cancelled', error: undefined, artifactId: undefined });
  }
  assert.equal(((await call('list_jobs', { projectId: busy, status: 'cancelled' })).jobs as Job[]).length, 20);
  assert.deepEqual((await call('list_jobs', { projectId: busy, status: 'running' })).jobs, []);
  await refused(call('cancel_job', { projectId, jobId: jobs[0]!.id }), 'not_found');
  assert((await jobStore.list(busy)).every(({ status }) => status !== 'cancelled'), 'the endings could not be saved');
  const next = await job('start_export', { projectId: busy });
  assert.equal(next.status, 'queued', 'exports that ended do not count, saved or not');
  await job('cancel_job', { projectId: busy, jobId: next.id });

  // Cancelled by its requestId while the exporter is still checking it: there never is a job.
  const checking = Promise.withResolvers<void>();
  accepting = (signal) => {
    checking.resolve();
    return once(signal, 'abort');
  };
  const requestId = randomUUID();
  const starting = refused(start({ requestId }), 'conflict', /cancelled/);
  await checking.promise;
  await refused(call('cancel_job', { projectId, jobId: requestId }), 'not_found');
  await starting;
  accepting = async () => {};

  // A moment later it is too late to refuse it, so it is a job that never runs.
  const late = randomUUID();
  let cancelling: Promise<Job>;
  accepted = () => { cancelling = job('cancel_job', { projectId, jobId: late }); };
  await start({ requestId: late });
  const { status, attempt } = await cancelling!;
  assert.deepEqual([status, attempt], ['cancelled', 0]);
  accepted = () => {};
}

// Only the newest finished records stay; an unfinished one is never dropped.
{
  const { id: full } = await createTestProject('Full');
  const { id } = await job('start_export', { projectId: full });
  const { complete } = await rendering(id);
  const record = (await jobStore.read(full, id))!;
  const old = Array.from({ length: 201 }, (_, index) => ({ ...record, id: randomUUID(), status: 'failed' as const, createdAt: index + 1 }));
  await jobStore.write({ ...record, id: randomUUID(), createdAt: 0 });
  await Promise.all(old.map(jobStore.write));
  await complete();
  await finished(full, id);
  const kept = await until(async () => {
    const records = await jobStore.list(full);
    return records.length === 201 && records;
  });
  assert.equal(kept[0]!.id, id);
  assert.equal(kept.at(-1)!.createdAt, 0, 'the unfinished one');
  assert.equal(kept.at(-2)!.createdAt, 3);
}

// Cancelling needs the scope with which that kind of job is started.
{
  const { id } = await start();
  const render = await rendering(id);
  const as = (...scopes: Scope[]) => dispatcher.dispatch('cancel_job', { projectId, jobId: id }, contextFor(principal(scopes)));
  await refused(as('read'), 'forbidden', /"export" or "edit"/);
  await refused(as('edit'), 'forbidden', /"export" scope/);
  assert.equal((await job('get_job', { projectId, jobId: id })).status, 'running');

  // One that will not stop is not called cancelled.
  render.deaf = true;
  await refused(as('export'), 'unavailable', /still stopping/);
  assert.equal((await jobStore.read(projectId, id))!.cancelRequested, true, 'a crash from here on would not start it again');
  assert.equal((await job('get_job', { projectId, jobId: id })).status, 'running');
  render.die();
  assert.equal((await finished(projectId, id)).status, 'cancelled');
}

// A normal stop ends waiting clients. The next service goes on with every job, as if it had waited all the time.
{
  // Storing a large file takes long: its checksum waits at this pipe, which opens once it is being read.
  const slow = await start();
  const { complete, file } = await rendering(slow.id);
  execFileSync('mkfifo', [file]);
  await complete();
  const pipe = await until(() => {
    try { return openSync(file, constants.O_WRONLY | constants.O_NONBLOCK); } catch { return undefined; }
  });
  renameSync(file, `${file}.pipe`);
  writeFileSync(file, 'large');
  const [stops, waits] = [await start(), await start()];
  (await rendering(stops.id)).update({ phase: 'rendering', progress: 0.5 });
  accepting = (signal) => once(signal, 'abort');
  const early = refused(start(), 'unavailable');
  const client = finished(projectId, stops.id);
  const began = Date.now();
  const stopped = stopJobs();
  await early;
  const { status, progress, error } = await client;
  assert.deepEqual([status, progress, error], ['queued', 0, undefined]);
  assert(Date.now() - began < 4500); // Not only after the 5 seconds that stopJobs gives to the rest.
  await refused(start(), 'unavailable');
  await stopped;
  const took = Date.now() - began;
  const whileStoring = (await jobStore.read(projectId, slow.id))!.status;
  writeFileSync(pipe, 'large');
  closeSync(pipe); // Before the checks: the process could not exit while the checksum waits.
  assert(took < 8000);
  assert.equal(whileStoring, 'running', 'its artifact is about to exist');
  const stored = await until(async () => (await jobStore.read(projectId, slow.id))!.artifactId);
  assert.equal((await openArtifact(projectId, stored)).artifact.jobId, slow.id);
  assert((await jobStore.list(busy)).every(({ status: saved }) => saved === 'cancelled'), 'what could not be saved before is saved now');

  accepting = async () => {};
  await recoverJobs();
  resumeJobs();
  for (const [id, attempts] of [[stops.id, 2], [waits.id, 1]] as const) {
    await (await rendering(id)).complete();
    const { attempt, interruptions, ...done } = await finished(projectId, id);
    assert.deepEqual([done.status, attempt, interruptions], ['completed', attempts, 0], 'the older one first');
  }
}

// The service may find the disk full when it starts. Clients hear the truth all the same, and the start after that stores it.
{
  const { id: full } = await createTestProject('Full disk');
  const id = randomUUID();
  const [{ kind: _kind, attempt: _attempt, interruptions: _interruptions, ...old }] = (await jobStore.list(projectId)).filter(({ status }) => status === 'completed') as [Job];
  // As an older service stored it, which could not go on with a job.
  await jobStore.write({ ...old, id, projectId: full, status: 'running', artifactId: undefined, request: { projectId: full } } as unknown as Job);
  const free = await fillDisk();
  for (const isFull of [true, false]) {
    if (!isFull) free();
    await recoverJobs();
    resumeJobs();
    const ended = await finished(full, id);
    const { jobs } = await call('list_jobs', { projectId: full }) as { jobs: Job[] };
    for (const { status, error } of [ended, ...jobs, await job('cancel_job', { projectId: full, jobId: id })]) {
      assert.deepEqual([status, error!.code, error!.retryable], ['failed', 'service_restarted', true]);
    }
  }
  assert.equal((await jobStore.read(full, id))!.status, 'failed');
}

assert.deepEqual(await inputStore.ids(projectId), [], 'nothing is left of jobs that have ended');
const expected = /could not keep the result|job .* failed: |worker of job .* died: SIGKILL|could not store job .* disk full|start_export failed .*disk full/;
assert.deepEqual(logged.filter((line) => !expected.test(line)), []);
console.log('headless jobs.verify: ok');
