// Real exports in real workers: their pictures and sound, media that is not in the library's own
// folder, a worker that dies in the middle, and what clients hear about failures.
import { contextFor, createTestProject, MEDIA_ROOT, principal, refused, TEST_ROOT, writeWav } from '../test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectDoc, TimelineItem, TransitionItem } from '../../../src/editor/types.ts';
import { createExportFailure, ExportFailureError } from '../../../src/export/exportFailure.ts';
import { ffmpegBin, ffprobeBin } from '../../media-binaries.ts';
import { uploadDir } from '../../media-dir.ts';
import { registerMediaReference } from '../../media-references.ts';
import { getStoredEntry, setStoredEntry } from '../../plugins/project-store.ts';
import { renderExportPlan } from '../../plugins/export-rendering.ts';
import type { ExportPlan } from '../../plugins/export-plan.ts';
import { GENERATION_JOBS_KV_KEY } from '../../storage/sqlite-migration.ts';
import { sqliteReadEntry, sqliteWriteEntry } from '../../storage/sqlite-store.ts';
import { openArtifact } from '../artifacts.ts';
import type { ApiError, JsonObject } from '../contract.ts';
import { createDispatcher } from '../dispatch.ts';
import { killProcesses } from '../job-processes.ts';
import { type Job, jobStore } from '../job-record.ts';
import { jobOperations } from '../operations/jobs.ts';
import { exportKind, exportRefusal, removeStaleRenders } from './export.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { disposeServeBundle } from '../../../remotion/serve-bundle.mjs';

const dispatcher = createDispatcher(jobOperations);
const caller = principal(['read', 'export']);
const job = async (name: string, args: JsonObject) => (await dispatcher.dispatch(name, args, contextFor(caller))).job as Job;
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };
mkdirSync(uploadDir(), { recursive: true });

// What the exporter refuses gets a code and words that suit a client of this API.
{
  const preflight = (code: string, message: string) => new ExportFailureError(
    createExportFailure({ stage: 'preflight', code, retryable: false, message }),
  );
  const words = (error: unknown) => {
    const { code, message } = exportRefusal(error);
    return `${code}: ${message}`;
  };
  assert.equal(words(preflight('insufficient_disk_space', 'Not enough free disk space.')), 'storage_full: Not enough free disk space.');
  assert.match(words(preflight('export_resolution_unsupported', '本机渲染器无法')), /^export_rejected: This canvas/);
  assert.equal(
    words(new Error(`frame range is bad in ${join(uploadDir(), 'My films', 'a.mp4')}\n    at secret (/x/y.ts:1)`)),
    'export_rejected: frame range is bad in …/My films/a.mp4',
  );
  // The real exporter names this failure; its message is for the editor and in Chinese.
  const outOfMemory = await renderExportPlan({} as ExportPlan, join(TEST_ROOT, 'x.mp4'), () => { throw new Error('JavaScript heap out of memory'); })
    .catch((error: ExportFailureError) => ({ message: error.message, failure: error.failure }));
  assert.deepEqual(exportKind.failure(outOfMemory as { message: string }), {
    code: 'export_out_of_memory',
    message: 'The service ran out of memory while exporting. Export a shorter range or a lower resolution.',
    retryable: false,
  });
}

// Renders that the editor left among the uploads go, unless they are recent or it still offers them to its user.
{
  const kept = randomUUID();
  await setStoredEntry(`export-recovery:${kept}`, { version: 1, renderId: kept, stage: 'output-ready' });
  const [stale, recent, offered] = [randomUUID(), randomUUID(), kept].map((id) => join(uploadDir(), `openchatcut-export-job-${id}.mp4`));
  for (const file of [stale!, recent!, offered!]) writeFileSync(file, 'half');
  for (const file of [stale!, offered!]) utimesSync(file, 1, 1);
  await removeStaleRenders();
  assert.deepEqual([stale!, recent!, offered!].map(existsSync), [false, true, true]);
}

const { id: projectId } = await createTestProject('Heard');
const start = (args: JsonObject = {}) => job('start_export', { projectId, ...args });
const read = (jobId: string, waitSeconds = 0) => job('get_job', { projectId, jobId, waitSeconds });
/** Returns the file of an export that ends well and has the tone in it. */
async function fileWithTone({ id }: Job): Promise<string> {
  let done = await read(id);
  // The first export builds the render bundle, which can take minutes.
  while (done.status === 'queued' || done.status === 'running') done = await read(id, 55);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  const { path } = await openArtifact(projectId, done.artifactId!);
  const samples = execFileSync(ffmpegBin(), ['-v', 'error', '-i', path, '-map', '0:a', '-ac', '1', '-f', 's16le', 'pipe:1']);
  assert(new Int16Array(new Uint8Array(samples).buffer).some((sample) => Math.abs(sample) > 1000), 'the tone is audible');
  return path;
}
async function rendering(id: string): Promise<Job> {
  for (;;) {
    const current = await read(id);
    if (current.processedFrames) return current;
    assert(current.status === 'queued' || current.status === 'running', JSON.stringify(current));
    await delay(50);
  }
}
const frames = (path: string) => JSON.parse(execFileSync(ffprobeBin(), [
  '-v', 'error', '-select_streams', 'v', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', path,
], { encoding: 'utf8' })).streams[0];

process.env.CC_RENDER_TIMEOUT_MS = '120000'; // Per frame. The default is ten minutes.
// The editor's paid generation in the same library is none of the workers' business.
const generations = { version: 1, jobs: [{
  id: randomUUID(), status: 'running', progress: 40, params: {}, createdAt: 1, updatedAt: 1, providerTaskId: 'paid',
  timestamps: { createdAt: 1, submittedAt: 1, acceptedAt: 1, updatedAt: 1 },
}] };
await sqliteWriteEntry(GENERATION_JOBS_KV_KEY, generations);
try {
  const key = `project:${projectId}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const [timeline] = doc.timelines;
  const tone = { ...timeline!.items[0]!, id: 'tone', kind: 'audio' as const, track: 'track_a1', src: '/media/uploads/tone.wav', durationInFrames: 900 };
  await setStoredEntry(key, { ...doc, timelines: [{ ...timeline!, items: [...timeline!.items, tone] }] });
  await assert.rejects(start(), (error: ApiError) => {
    const [issue] = error.details!.issues as Array<{ code: string; itemId: string }>;
    return error.code === 'export_rejected' && issue!.code === 'missing_source' && issue!.itemId === 'tone';
  });
  await refused(start({ startFrame: 50, endFrameExclusive: 10 }), 'invalid_request', /frame range/);
  await refused(start({ format: 'audio', codec: 'h264' }), 'invalid_request', /codec/);

  // Now with the media, which stays where it is in the media root. The export links to it until it has ended.
  writeWav(join(MEDIA_ROOT, 'tone.wav'), 30);
  await registerMediaReference(uploadDir(), 'tone.wav', join(MEDIA_ROOT, 'tone.wav'));
  const links = () => readdirSync(join(uploadDir(), 'export-references'));
  const short = await start({ name: 'Real', resolution: '720p', endFrameExclusive: 90 });
  assert.equal(short.totalFrames, 90);
  assert.equal(links().length, 1);

  // Its worker dies in the middle. The export starts again by itself, with the same media.
  const { attempt } = await rendering(short.id);
  assert.equal(attempt, 1);
  await killProcesses((await jobStore.read(projectId, short.id))!.tempDir!);
  const { codec_name, width, height, nb_read_frames } = frames(await fileWithTone(short));
  assert.deepEqual([codec_name, width, height, nb_read_frames], ['h264', 1280, 720, '90']);
  const again = await read(short.id);
  assert.deepEqual([again.attempt, again.interruptions], [2, 1]);

  const long = await start({ name: 'Long' });
  await rendering(long.id);
  const { tempDir } = (await jobStore.read(projectId, long.id))!;
  assert.equal((await job('cancel_job', { projectId, jobId: long.id })).status, 'cancelled');
  for (const end = Date.now() + 5000; links().length;) {
    assert(Date.now() < end, 'the links stayed');
    await delay(20);
  }
  assert(!existsSync(tempDir!));

  // The sound alone must not wait for pictures that nobody draws, as an effect and a transition do.
  execFileSync(ffmpegBin(), [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x36:rate=30:duration=1',
    '-c:v', 'mpeg4', join(uploadDir(), 'moving.mp4'), '-frames:v', '1', join(uploadDir(), 'still.png'),
  ]);
  const picture = { ...tone, track: 'track_v1', durationInFrames: 15 };
  const items: TimelineItem[] = [
    { ...picture, id: 'moving', kind: 'video', src: '/media/uploads/moving.mp4', effects: [{ id: 'fx', assetId: 'builtin:fx-circle-mask' }] },
    { ...picture, id: 'still', kind: 'image', src: '/media/uploads/still.png', startFrame: 15 },
    { ...tone, durationInFrames: 30 },
  ];
  const transitions: TransitionItem[] = [
    { id: 'tr', type: 'cross-dissolve', durationInFrames: 8, outgoingItemId: 'moving', incomingItemId: 'still', trackId: 'track_v1' },
  ];
  await setStoredEntry(key, { ...doc, timelines: [{ ...timeline!, items, transitions }] });
  await fileWithTone(await start({ name: 'Sound', format: 'audio', codec: 'wav' }));
} finally {
  await disposeServeBundle();
}
assert.deepEqual((await sqliteReadEntry(GENERATION_JOBS_KV_KEY)).value, generations);
assert.deepEqual(logged.filter((line) => !line.includes('the worker of job')), []);
console.log('headless export.verify: ok');
