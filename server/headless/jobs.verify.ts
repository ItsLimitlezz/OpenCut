import { contextFor, createTestProject, fillDisk, principal, refused, TEST_ROOT, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectDoc, TimelineItem, TransitionItem } from '../../src/editor/types.ts';
import { createExportFailure, ExportFailureError } from '../../src/export/exportFailure.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { uploadDir } from '../media-dir.ts';
import type { startExportJob } from '../plugins/export-job-submission.ts';
import type { ExportPlan, ExportRequest } from '../plugins/export-plan.ts';
import { renderExportPlan } from '../plugins/export-rendering.ts';
import { createGenerationJob, getGenerationJobSnapshot, type UpdateGenerationJob } from '../plugins/generation-jobs.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { artifactStore, openArtifact } from './artifacts.ts';
import type { ApiError, JsonObject } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { type Job, recoverJobs, replaceRenderer, stopJobs } from './jobs.ts';
import { jobOperations } from './operations/jobs.ts';
import { recordStore } from './records.ts';
import { applyEdit } from './transaction.ts';

const caller = principal(['read', 'export', 'edit']);
const dispatcher = createDispatcher(jobOperations);
const call = (name: string, args: JsonObject, signal?: AbortSignal) => dispatcher.dispatch(name, args, contextFor(caller, signal));
const job = async (name: string, args: JsonObject, signal?: AbortSignal) => (await call(name, args, signal)).job as Job;
const onDisk = recordStore<Job>('jobs', (value) => value as unknown as Job);
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

// Everything but Remotion is real: the fake renders by writing a file when it is told to.
interface Render {
  readonly body: ExportRequest;
  readonly file: string;
  readonly update: UpdateGenerationJob;
  complete(): void;
  fail(error: Error): void;
  /** Ignores the cancellation, like a renderer that hangs. */
  deaf: boolean;
}
const renders = new Map<string, Render>();
let accepting: (signal: AbortSignal) => Promise<unknown> = async () => {};
const fakeRenderer: typeof startExportJob = async (body, { controller }) => {
  await accepting(controller.signal);
  const id = body!.operationId as string;
  const assetId = randomUUID();
  const file = join(uploadDir(), `openchatcut-export-job-${assetId}.mp4`);
  const params: JsonObject = { format: 'video', codec: 'h264', name: `${body!.name ?? 'export'}.mp4`, totalFrames: 60 };
  controller.signal.throwIfAborted();
  await createGenerationJob(params, (_id, update) => new Promise((resolve, reject) => {
    const render: Render = {
      body: body!,
      file,
      update,
      deaf: false,
      complete() {
        if (!existsSync(file)) writeFileSync(file, `video of ${id}`);
        resolve({ assetId, kind: 'video', name: 'x', path: `/media/uploads/${basename(file)}`, durationSeconds: 2, codec: 'h264' });
      },
      fail(error) {
        params.exportFailure = error instanceof ExportFailureError ? error.failure : undefined;
        reject(error);
      },
    };
    controller.signal.addEventListener('abort', () => { if (!render.deaf) render.fail(new Error('aborted')); });
    renders.set(id, render);
  }), { operationId: id, cleanupPolicy: 'server-export' });
  return id;
};
const realRenderer = replaceRenderer(fakeRenderer);
mkdirSync(uploadDir(), { recursive: true });

async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (const began = Date.now(); Date.now() - began < 30_000;) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw new Error('waited too long');
}
const rendering = (id: string) => until(() => renders.get(id));
const finished = (projectId: string, jobId: string) => job('get_job', { projectId, jobId, waitSeconds: 20 });
const { id: projectId, revision } = await createTestProject();
const start = (args: JsonObject = {}) => job('start_export', { projectId, ...args });

// A job shows live progress, and becomes a completed job with a complete artifact.
{
  const queued = await start({ name: 'First cut', expectedRevision: revision });
  assert.deepEqual({ ...queued, id: '', createdAt: 0 }, {
    id: '', createdAt: 0, projectId, status: 'queued', revision, timelineId: queued.timelineId, format: 'video',
    name: 'First cut.mp4', createdBy: { id: caller.id, name: caller.name }, progress: 0, totalFrames: 60,
  });
  const { update, complete, file } = await rendering(queued.id);
  await update({ phase: 'rendering', progress: 50, processedFrames: 30, totalFrames: 60 });
  const running = await until(async () => {
    const current = await job('get_job', { projectId, jobId: queued.id });
    return current.progress === 0.5 && current;
  });
  assert.equal(running.status, 'running');
  assert.equal(running.phase, 'rendering');
  assert.equal(running.processedFrames, 30);
  assert.equal((await onDisk.read(projectId, queued.id))!.status, 'running');
  assert.notEqual((await onDisk.read(projectId, queued.id))!.progress, 0.5, 'progress alone is not written to disk');

  const waiting = finished(projectId, queued.id);
  const before = Date.now();
  complete();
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
  assert.equal(existsSync(file), false, 'the render moved into the artifact');
  await until(() => !getGenerationJobSnapshot(done.id));
  assert.deepEqual(await job('get_job', { projectId, jobId: done.id }), done, 'the stored record says the same');
  assert.deepEqual(await job('cancel_job', { projectId, jobId: done.id }), done, 'a finished job stays as it is');
}

// The export shows the project as it was, even when it is edited before the render starts.
{
  const { id, revision: first } = await createTestProject();
  const queued = await job('start_export', { projectId: id });
  await applyEdit({ projectId: id, expectedRevision: first, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 300 } }], principal: caller });
  const { body, complete } = await rendering(queued.id);
  assert.equal(queued.revision, first);
  assert.equal((body.project as ProjectDoc).timelines[0]!.items[1]!.startFrame, 30);
  assert.equal((body.state as { items: Array<{ startFrame: number }> }).items[1]!.startFrame, 30);
  await refused(job('start_export', { projectId: id, expectedRevision: first }), 'stale_revision');
  complete();
  await finished(id, queued.id);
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
  (await rendering(requestId)).complete();
  const done = await finished(projectId, requestId);
  assert.deepEqual(await start({ requestId, name: 'same' }), done, 'also after it has finished');
  await refused(start({ requestId }), 'conflict');
  assert.equal(((await call('list_jobs', { projectId })).jobs as Job[]).filter(({ id }) => id === requestId).length, 1);
}

// What the exporter refuses is answered at once, leaves no job and does not use up the requestId.
{
  const requestId = randomUUID();
  const refuse = (error: Error) => { accepting = async () => { throw error; }; };
  const preflight = (code: string, message: string, extra = {}) => new ExportFailureError(
    createExportFailure({ stage: 'preflight', code, retryable: false, message, ...extra }),
  );
  refuse(preflight('insufficient_disk_space', 'Not enough free disk space for this export.'));
  await refused(start({ requestId }), 'storage_full', /disk space/);
  refuse(preflight('export_resolution_unsupported', '本机渲染器无法'));
  await refused(start({ requestId }), 'export_rejected', /^This canvas/);
  refuse(new Error(`frame range is bad in ${join(uploadDir(), 'My films', 'a.mp4')}\n    at secret (/x/y.ts:1)`));
  await assert.rejects(start({ requestId }), (error: ApiError) => (
    error.code === 'export_rejected' && error.message === 'frame range is bad in …/My films/a.mp4'
  ));
  accepting = async () => {};
  await refused(call('get_job', { projectId, jobId: requestId }), 'not_found');
  await refused(start({ timelineId: 'nope' }), 'not_found');
  const { id: empty } = await createTestProject('Empty', 0);
  await refused(job('start_export', { projectId: empty }), 'export_rejected', /empty/);
  for (const wrong of [{ codec: 'av1' }, { fps: 23 }, { resolution: '8k' }, { requestId: '00000000-0000-0000-0000-000000000000' }]) {
    await refused(start(wrong), 'invalid_request');
  }
  await start({ requestId });
  (await rendering(requestId)).complete();
  assert.equal((await finished(projectId, requestId)).status, 'completed');
}

// A render that fails later is a failed job with a reason a person can read, without host paths.
{
  const failed = await start();
  (await rendering(failed.id)).fail(new ExportFailureError(createExportFailure({
    stage: 'render', code: 'export_render_failed', retryable: true, message: `Cannot decode ${TEST_ROOT}/library/a b/clip.mp4\n    at x`,
  })));
  const { status, error, artifactId, startedAt } = await finished(projectId, failed.id);
  assert.deepEqual({ status, error, artifactId }, {
    status: 'failed',
    error: { code: 'export_render_failed', message: 'Cannot decode …/a b/clip.mp4', retryable: true },
    artifactId: undefined,
  });
  assert(startedAt);
  const outOfMemory = await start();
  const { file: output, fail } = await rendering(outOfMemory.id);
  // The real exporter names this failure; its message is for the editor and in Chinese.
  await renderExportPlan({} as ExportPlan, output, () => { throw new Error('JavaScript heap out of memory'); }).catch(fail);
  assert.deepEqual((await finished(projectId, outOfMemory.id)).error, {
    code: 'export_out_of_memory',
    message: 'The service ran out of memory while exporting. Export a shorter range or a lower resolution.',
    retryable: false,
  });

  // The render ended but its file cannot be stored. It does not stay behind.
  const { id: blocked } = await createTestProject('Blocked');
  const lost = await job('start_export', { projectId: blocked });
  const { complete, file } = await rendering(lost.id);
  writeFileSync(artifactStore.directory(blocked), 'not a folder');
  complete();
  const { status: lostStatus, error: lostError } = await finished(blocked, lost.id);
  assert.equal(lostStatus, 'failed');
  assert.equal(lostError!.code, 'artifact_not_stored');
  assert(!lostError!.message.includes('/'));
  await until(() => !existsSync(file));
}

// A crash or a late refusal can leave the exporter's own job behind. It must not pass for the new export.
{
  const requestId = randomUUID();
  const leftover = Promise.withResolvers<never>();
  await createGenerationJob({}, () => leftover.promise, { operationId: requestId, cleanupPolicy: 'server-export' });
  await refused(start({ requestId }), 'unavailable', /still stopping/);
  leftover.reject(new Error('stopped'));
  await until(() => getGenerationJobSnapshot(requestId)?.status === 'failed');
  await start({ requestId });
  (await rendering(requestId)).complete();
  assert.equal((await finished(projectId, requestId)).status, 'completed');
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
  complete();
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
  for (const { id, status, error, artifactId } of cancelled) {
    assert.deepEqual({ status, error, artifactId }, { status: 'cancelled', error: undefined, artifactId: undefined });
    assert.notEqual(getGenerationJobSnapshot(id)?.status, 'running');
  }
  assert.equal(((await call('list_jobs', { projectId: busy, status: 'cancelled' })).jobs as Job[]).length, 20);
  assert.deepEqual((await call('list_jobs', { projectId: busy, status: 'running' })).jobs, []);
  await refused(call('cancel_job', { projectId, jobId: jobs[0]!.id }), 'not_found');
  assert((await onDisk.list(busy)).every(({ status }) => status !== 'cancelled'), 'the endings could not be saved');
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
}

// Only the newest finished records stay; an unfinished one is never dropped.
{
  const { id: full } = await createTestProject('Full');
  const { id } = await job('start_export', { projectId: full });
  const { complete } = await rendering(id);
  const record = (await onDisk.read(full, id))!;
  const old = Array.from({ length: 201 }, (_, index) => ({ ...record, id: randomUUID(), status: 'failed' as const, createdAt: index + 1 }));
  await onDisk.write({ ...record, id: randomUUID(), createdAt: 0 });
  await Promise.all(old.map(onDisk.write));
  complete();
  await finished(full, id);
  const kept = await until(async () => {
    const records = await onDisk.list(full);
    return records.length === 201 && records;
  });
  assert.equal(kept[0]!.id, id);
  assert.equal(kept.at(-1)!.createdAt, 0, 'the unfinished one');
  assert.equal(kept.at(-2)!.createdAt, 3);
}

// The real exporter, while a render that ignores its cancellation is being waited for.
{
  const hung = await start();
  const render = await rendering(hung.id);
  render.deaf = true;
  const cancelling = refused(job('cancel_job', { projectId, jobId: hung.id }), 'unavailable');
  replaceRenderer(realRenderer);
  // @ts-expect-error — plain .mjs render pipeline has no .d.ts
  const { disposeServeBundle } = await import('../../remotion/serve-bundle.mjs');
  /** Returns the file of an export that ends well and has the tone in it. */
  const fileWithTone = async ({ projectId, id: jobId }: Job): Promise<string> => {
    let done = await job('get_job', { projectId, jobId });
    // The first export in a process builds the render bundle, which can take minutes.
    while (done.status === 'queued' || done.status === 'running') {
      done = await job('get_job', { projectId, jobId, waitSeconds: 55 });
    }
    assert.equal(done.status, 'completed', JSON.stringify(done.error));
    const { path } = await openArtifact(projectId, done.artifactId!);
    const samples = execFileSync(ffmpegBin(), ['-v', 'error', '-i', path, '-map', '0:a', '-ac', '1', '-f', 's16le', 'pipe:1']);
    assert(new Int16Array(new Uint8Array(samples).buffer).some((sample) => Math.abs(sample) > 1000), 'the tone is audible');
    return path;
  };
  process.env.CC_RENDER_TIMEOUT_MS = '120000'; // Per frame. The default is ten minutes.
  try {
    const { id: heard } = await createTestProject('Heard');
    const key = `project:${heard}`;
    const doc = (await getStoredEntry(key)).value as ProjectDoc;
    const [timeline] = doc.timelines;
    const tone = { ...timeline!.items[0]!, id: 'tone', kind: 'audio' as const, track: 'track_a1', src: '/media/uploads/tone.wav' };
    await setStoredEntry(key, { ...doc, timelines: [{ ...timeline!, items: [...timeline!.items, tone] }] });
    await assert.rejects(job('start_export', { projectId: heard }), (error: ApiError) => {
      const [issue] = error.details!.issues as Array<{ code: string; itemId: string }>;
      return error.code === 'export_rejected' && issue!.code === 'missing_source' && issue!.itemId === 'tone';
    });
    await refused(start({ startFrame: 50, endFrameExclusive: 10 }), 'invalid_request', /frame range/);
    await refused(start({ format: 'audio', codec: 'h264' }), 'invalid_request', /codec/);

    // Now with the media in place, which the renderer has to find in this library.
    writeWav(join(uploadDir(), 'tone.wav'), 1);
    const short = await job('start_export', { projectId: heard, name: 'Real', resolution: '720p', endFrameExclusive: 6 });
    const long = await start({ name: 'Long' });
    assert.equal(short.totalFrames, 6);
    const [video] = JSON.parse(execFileSync(ffprobeBin(), [
      '-v', 'error', '-select_streams', 'v', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', await fileWithTone(short),
    ], { encoding: 'utf8' })).streams;
    assert.deepEqual([video.codec_name, video.width, video.height, video.nb_read_frames], ['h264', 1280, 720, '6']);
    await until(() => !getGenerationJobSnapshot(short.id));

    await until(async () => (await job('get_job', { projectId, jobId: long.id })).phase === 'rendering');
    assert.equal((await job('cancel_job', { projectId, jobId: long.id })).status, 'cancelled');
    await until(() => !readdirSync(uploadDir()).some((name) => name.startsWith('openchatcut-export-job-')));

    // The sound alone must not wait for pictures that nobody draws, as an effect and a transition do.
    execFileSync(ffmpegBin(), [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=30:duration=1',
      '-c:v', 'mpeg4', join(uploadDir(), 'moving.mp4'), '-frames:v', '1', join(uploadDir(), 'still.png'),
    ]);
    const picture = { ...tone, track: 'track_v1', durationInFrames: 15 };
    const items: TimelineItem[] = [
      { ...picture, id: 'moving', kind: 'video', src: '/media/uploads/moving.mp4', effects: [{ id: 'fx', assetId: 'builtin:fx-circle-mask' }] },
      { ...picture, id: 'still', kind: 'image', src: '/media/uploads/still.png', startFrame: 15 },
      tone,
    ];
    const transitions: TransitionItem[] = [
      { id: 'tr', type: 'cross-dissolve', durationInFrames: 8, outgoingItemId: 'moving', incomingItemId: 'still', trackId: 'track_v1' },
    ];
    await setStoredEntry(key, { ...doc, timelines: [{ ...timeline!, items, transitions }] });
    await fileWithTone(await job('start_export', { projectId: heard, name: 'Sound', format: 'audio', codec: 'wav' }));
  } finally {
    await disposeServeBundle();
    replaceRenderer(fakeRenderer);
  }
  await cancelling;
  assert.equal((await job('get_job', { projectId, jobId: hung.id })).status, 'running', 'it does not claim to be cancelled');
  render.fail(new Error('stopped at last'));
  assert.equal((await finished(projectId, hung.id)).status, 'cancelled');
}

// Shutdown ends waiting clients and stops the renders, also one that hangs, and says why.
{
  const waitingToStart = Promise.withResolvers<void>();
  const [stopsAtOnce, hangs, slow] = [await start(), await start(), await start()];
  await rendering(stopsAtOnce.id);
  (await rendering(hangs.id)).deaf = true;
  // Storing a large file takes long: its checksum waits at this pipe, which opens once it is being read.
  const { complete, file } = await rendering(slow.id);
  execFileSync('mkfifo', [file]);
  complete();
  const pipe = await until(() => {
    try { return openSync(file, constants.O_WRONLY | constants.O_NONBLOCK); } catch { return undefined; }
  });
  renameSync(file, `${file}.pipe`);
  writeFileSync(file, 'large');
  accepting = () => waitingToStart.promise;
  const early = refused(start(), 'unavailable');
  const client = finished(projectId, stopsAtOnce.id);
  const began = Date.now();
  const stopped = stopJobs();
  waitingToStart.resolve();
  await early;
  assert.equal((await client).error!.code, 'service_restarted');
  assert(Date.now() - began < 2000);
  await refused(start(), 'unavailable');
  await stopped;
  const took = Date.now() - began;
  const whileStoring = (await onDisk.read(projectId, slow.id))!.status;
  writeFileSync(pipe, 'large');
  closeSync(pipe); // Before the checks: the process could not exit while the checksum waits.
  assert(took < 8000);
  for (const { id } of [stopsAtOnce, hangs]) {
    const { status, error, finishedAt } = (await onDisk.read(projectId, id))!;
    assert.equal(status, 'failed');
    assert.deepEqual([error!.code, error!.retryable, typeof finishedAt], ['service_restarted', true, 'number']);
  }
  assert((await onDisk.list(busy)).every(({ status }) => status === 'cancelled'), 'what could not be saved before is saved now');
  assert.equal(whileStoring, 'running', 'not failed: its artifact is about to exist');
  const stored = await until(async () => (await onDisk.read(projectId, slow.id))!.artifactId);
  assert.equal((await openArtifact(projectId, stored)).artifact.jobId, slow.id);
}

// After a crash, unfinished jobs are failed ones, unless their file was already stored.
// Finished jobs stay, and so do files that are recent or that the editor still offers its user.
{
  accepting = async () => {};
  const before = await onDisk.list(projectId);
  const [completed, stored] = before.filter(({ status }) => status === 'completed') as [Job, Job];
  await onDisk.write({ ...stored, status: 'running', artifactId: undefined });
  const [queued, running] = (['queued', 'running'] as const).map((status) => ({ ...completed, id: randomUUID(), status, phase: status, artifactId: undefined }));
  await onDisk.write(queued!);
  await onDisk.write(running!);
  const kept = randomUUID();
  await setStoredEntry(`export-recovery:${kept}`, { version: 1, renderId: kept, stage: 'output-ready' });
  const [stale, recent, offered] = [randomUUID(), randomUUID(), kept].map((id) => join(uploadDir(), `openchatcut-export-job-${id}.mp4`));
  for (const file of [stale!, recent!, offered!]) writeFileSync(file, 'half');
  for (const file of [stale!, offered!]) utimesSync(file, 1, 1);
  await recoverJobs();
  for (const { id } of [queued!, running!]) {
    const { status, error, phase } = await job('get_job', { projectId, jobId: id });
    assert.deepEqual([status, error!.code, error!.retryable, phase], ['failed', 'service_restarted', true, undefined]);
  }
  assert.deepEqual(await onDisk.read(projectId, completed.id), completed);
  const recovered = (await onDisk.read(projectId, stored.id))!;
  assert.deepEqual([recovered.status, recovered.artifactId], ['completed', stored.artifactId]);
  assert.deepEqual([stale!, recent!, offered!].map(existsSync), [false, true, true]);
  const again = await start();
  (await rendering(again.id)).complete();
  assert.equal((await finished(projectId, again.id)).status, 'completed', 'the service works again');
}

// The next start may find the disk full. Clients hear the truth all the same, and the start after that stores it.
const { id: full } = await createTestProject('Full disk');
{
  const id = randomUUID();
  const [finishedJob] = (await onDisk.list(projectId)).filter(({ status }) => status === 'completed');
  await onDisk.write({ ...finishedJob!, id, projectId: full, status: 'running', artifactId: undefined, request: { projectId: full } });
  const free = await fillDisk();
  for (const isFull of [true, false]) {
    if (!isFull) free();
    await recoverJobs();
    const { jobs } = await call('list_jobs', { projectId: full }) as { jobs: Job[] };
    for (const { status, error } of [...jobs, await finished(full, id), await job('cancel_job', { projectId: full, jobId: id })]) {
      assert.deepEqual([status, error!.code], ['failed', 'service_restarted']);
    }
  }
  assert.equal((await onDisk.read(full, id))!.status, 'failed');
}
// The last one is from the renderer, when a page that it wants to close is gone already.
const expected = /could not keep the result|export .* failed|could not store export .* disk full|Was not able to close puppeteer page/;
assert.deepEqual(logged.filter((line) => !expected.test(line)), []);
console.log('headless jobs.verify: ok');
