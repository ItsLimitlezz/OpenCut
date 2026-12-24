// The acceptance test for narration: a client without a UI turns a recording into a cut with captions,
// once as a sound and once as a video. Everything goes through a real `occ serve`, which is killed in
// the middle of the recognition and of an export. Whisper.cpp is a stand-in that hears tones as words,
// so that the finished video can be asked which words are still in it, and when.
import { MEDIA_ROOT, TEST_ROOT } from './test-library.ts';
import { holdRecogniser, recogniserRuns, SPEECH_PRELOAD } from './test-speech.ts';
import { FPS, heardTones, WORD_FRAMES, writeSpeech } from './test-tones.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { checkRuntime } from '../../cli/commands/doctor.ts';
import { ffmpegBin, ffprobeBin } from '../media-binaries.ts';
import { API_PREFIX } from './contract.ts';
import { issueMachineKey } from './machine-keys.ts';

type Json = Record<string, any>;

const TSX = import.meta.resolve('tsx');
const RENDERER = join(TEST_ROOT, 'renderer');
// The start-up check wants models that a fresh checkout does not have, and it has its own tests.
const PRELOAD = join(TEST_ROOT, 'no-doctor.mjs');
writeFileSync(PRELOAD, `
  import { registerHooks } from 'node:module';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context) });
`);

// --- The service and its client ---------------------------------------------------------------

const children = new Set<ChildProcess>();
let serviceLog = '';
// First, or a running service would write into the folder that test-library.ts removes on exit.
process.prependListener('exit', (code) => {
  if (code) console.error(`The service said:\n${serviceLog}`);
  children.forEach((child) => child.kill('SIGKILL'));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

function startNode(...args: string[]) {
  const child = spawn(process.execPath, ['--import', TSX, ...args], {
    // What is killed leaves its temporary files behind.
    env: { ...process.env, CC_REMOTION_BUNDLE: RENDERER, TMPDIR: TEST_ROOT }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.stderr.on('data', (chunk) => { serviceLog += chunk; });
  return child;
}

let service!: ReturnType<typeof startNode>;
let origin!: string;
async function serve(): Promise<void> {
  service = startNode(
    '--import', pathToFileURL(PRELOAD).href, '--import', SPEECH_PRELOAD, join(import.meta.dirname, '../../cli/main.ts'), 'serve', '--port', '0', '--json',
  );
  let output = '';
  for await (const chunk of service.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.endsWith('}\n')) {
      ({ origin } = JSON.parse(output));
      return;
    }
  }
  throw new Error('the service did not start');
}
/** Nobody can tidy up, and the next service has to find out. */
async function killService(): Promise<void> {
  service.kill('SIGKILL');
  await once(service, 'exit');
}

const { token } = await issueMachineKey({ name: 'narrator', scopes: ['read', 'create', 'import', 'edit', 'export'] });
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
async function ask(operation: string, args: Json): Promise<Json> {
  const response = await fetch(`${origin}${API_PREFIX}/${operation}`, { method: 'POST', headers, body: JSON.stringify(args) });
  return response.json() as Promise<Json>;
}
async function call(operation: string, args: Json): Promise<Json> {
  const { ok, result, error } = await ask(operation, args);
  assert(ok, `${operation}: ${JSON.stringify(error)}`);
  return result;
}
/** Send a request and hang up after a moment, whether or not there is an answer. */
async function callAndLeave(operation: string, args: Json, patience: number): Promise<void> {
  const leaving = request(`${origin}${API_PREFIX}/${operation}`, { method: 'POST', headers });
  leaving.on('error', () => undefined);
  leaving.end(JSON.stringify(args));
  await delay(patience);
  leaving.destroy();
}
async function until<T>(what: string, find: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  for (const limit = Date.now() + 3 * 60_000; Date.now() < limit; await delay(50)) {
    const found = await find();
    if (found) return found;
  }
  throw new Error(`never happened: ${what}`);
}
async function finished(projectId: string, jobId: string): Promise<Json> {
  const { job } = await until(`the end of job ${jobId}`, async () => {
    const answer = await call('get_job', { projectId, jobId, waitSeconds: 30 });
    return !['queued', 'running'].includes(answer.job.status) && answer;
  });
  assert.equal(job.status, 'completed', JSON.stringify(job.error));
  return job;
}

// --- The recording ----------------------------------------------------------------------------

// Two fillers, a sentence that is started again, a pause of two seconds and one of eleven.
const SCRIPT = 'welcome@15 um@30 everyone@45 we@60 start@75 here@90 we@105 start@120 here@135 today@150 uh@225 tomorrow@240 goodbye@585';
const LENGTH = 630;
const FIRST_PART = 'welcome um everyone we start here we start here today uh tomorrow';
const KEPT = 'welcome everyone we start here today tomorrow goodbye'.split(' ');
const [sound, film] = [join(MEDIA_ROOT, 'narration.wav'), join(MEDIA_ROOT, 'film.mp4')];
writeSpeech(sound, SCRIPT, LENGTH);
execFileSync(ffmpegBin(), [
  '-v', 'error', '-f', 'lavfi', '-i', `color=black:s=320x180:r=${FPS}:d=${LENGTH / FPS}`, '-i', sound, '-c:v', 'libx264', '-c:a', 'aac', '-b:a', '128k', film,
]);

const hasChromium = (await checkRuntime()).some(({ name, ok }) => name === 'chromium' && ok);
const module = JSON.stringify(import.meta.resolve('../../remotion/serve-bundle.mjs'));
const bundling = hasChromium && once(startNode('-e', `import(${module}).then((bundle) => bundle.prebuildServeBundle(${JSON.stringify(RENDERER)}))`), 'exit');
await serve();

interface Narration { readonly kind: 'audio' | 'video'; readonly track: string; readonly projectId: string; readonly assetId: string; readonly jobId: string }

const revisionOf = async (projectId: string): Promise<string> => (await call('read_timeline', { projectId })).revision;
const edit = async (projectId: string, ...edits: Json[]) => call('apply_edit', { projectId, expectedRevision: await revisionOf(projectId), edits });
const step = (tool: string, args: Json) => ({ tool, args });

async function importMedia(kind: Narration['kind'], file: string): Promise<Narration> {
  const { projectId, revision } = await call('create_project', { name: `Narrated ${kind}`, width: 640, height: 360, fps: FPS });
  const { imported: [{ id: assetId }] } = await call('import_assets', { projectId, expectedRevision: revision, paths: [file] });
  return { kind, track: kind === 'audio' ? 'A1' : 'V1', projectId, assetId, jobId: randomUUID() };
}
const narrations = [await importMedia('audio', sound), await importMedia('video', film)] as const;

// --- Recognising, with a caller that leaves and a service that dies -----------------------------

const release = holdRecogniser('goodbye');
for (const { projectId, assetId, jobId } of narrations) {
  // The client never learns whether it worked, and may just ask again. A request that the service has
  // not read yet when the client leaves is lost, so it stays longer each time.
  let patience = 0;
  await until('the job is there', async () => {
    await callAndLeave('start_transcription', { projectId, assetId, requestId: jobId }, patience += 50);
    await delay(500);
    return (await ask('get_job', { projectId, jobId })).ok as boolean;
  });
}
const recogniser = await until('the second part is being recognised', () => recogniserRuns()[1]);
// Meanwhile the clips are placed. That must not make the words useless.
for (const { kind, projectId, assetId } of narrations) {
  await edit(projectId,
    ...(kind === 'audio' ? [step('edit_track', { action: 'create', json: '{"trackType":"audio"}' })] : []),
    step('edit_item', { adds: [{ type: kind, assetId, startFrame: 0 }] }));
}
const placed = await Promise.all(narrations.map(({ projectId }) => call('read_timeline', { projectId })));
assert.deepEqual(await Promise.all(narrations.map(async ({ projectId, jobId }) => (await call('get_job', { projectId, jobId })).job.status)), ['running', 'queued']);
await killService();
await until('the recogniser ends with its service', () => {
  try { return !process.kill(recogniser.pid, 0); } catch { return true; }
});
release();
await serve();
for (const [index, { projectId, assetId, jobId }] of narrations.entries()) {
  const { attempt, interruptions, output } = await finished(projectId, jobId);
  assert.deepEqual([attempt, interruptions, output.words], index ? [1, 0, 13] : [2, 1, 13]);
  const { items, revision } = await call('read_timeline', { projectId });
  assert.deepEqual(items, placed[index]!.items);
  assert.notEqual(revision, placed[index]!.revision);
  assert.equal((await call('start_transcription', { projectId, assetId, requestId: jobId })).job.status, 'completed');
}
// Only the part during which the service died was recognised twice.
assert.deepEqual(recogniserRuns().map(({ words }) => words), [FIRST_PART, 'goodbye', 'goodbye', FIRST_PART, 'goodbye']);

// --- Cleaning, captions and the finished video ---------------------------------------------------

const picture = async ({ projectId }: Narration, frame: number) => (
  sharp(Buffer.from((await call('render_frames', { projectId, frames: [frame] })).images[0].data, 'base64')).greyscale().raw().toBuffer()
);

async function finish(narration: Narration, before: string): Promise<void> {
  const { projectId, track, kind } = narration;
  const inspect = async (tool: string, args: Json = {}) => (await call('inspect', { projectId, tool, args })).result;
  const attach = step('transcribe_track', { track });
  // The words change the project, so an edit from before them is stale.
  const stale = await ask('apply_edit', { projectId, expectedRevision: before, edits: [attach] });
  assert.equal(stale.error.code, 'stale_revision');
  assert.equal((await edit(projectId, attach)).results[0].result.attached[0].words, 13);
  assert.equal((await edit(projectId, attach)).changed, false);

  const clean = { track, only: 'fillers,silence', silence: 'compress:400' };
  const { retakes } = await inspect('clean_script', { ...clean, dryRun: true });
  await edit(projectId, step('clean_script', { ...clean, removeWords: retakes.flatMap(({ removeWords }: Json) => removeWords) }));
  const captions = [
    step('edit_captions', { action: 'enable', track, preset: 'black-bar' }),
    step('edit_captions', { action: 'source_set', json: '{"mode":"timeline"}' }),
    step('edit_captions', { action: 'style', json: '{"pacing":"word","wordsPerPage":1}' }),
  ];
  await edit(projectId, ...captions);
  const { pages } = await inspect('read_captions');
  assert.deepEqual(pages.map(({ words }: Json) => words.map(({ text }: Json) => text).join(' ')), KEPT, `${kind}: ${JSON.stringify(pages)}`);
  const { timeline: { durationInFrames }, revision } = await call('read_timeline', { projectId });
  // Eight words, and pauses of 0.4 seconds instead of two and eleven.
  assert(durationInFrames >= 8 * 15 + 2 * 12 - 6 && durationInFrames <= 8 * 15 + 2 * 12 + 60, `${kind}: ${durationInFrames} frames`);
  if (!hasChromium) return;

  await bundling;
  const frame = Math.round((pages[1].start / 1000) * FPS) + 3;
  if (kind === 'video') {
    const shown = await picture(narration, frame);
    await edit(projectId, step('edit_captions', { action: 'disable' }));
    const hidden = await picture(narration, frame);
    assert(shown.some((value, index) => Math.abs(value - hidden[index]!) > 100), 'the caption is not in the picture');
    await edit(projectId, ...captions);
    assert.equal(await revisionOf(projectId), revision);
  }

  const { job } = await call('start_export', { projectId, name: 'narrated' });
  if (kind === 'video') {
    await until('frames are rendered', async () => (await call('get_job', { projectId, jobId: job.id })).job.processedFrames > 0);
    await killService();
    await serve();
  }
  const { artifactId, interruptions } = await finished(projectId, job.id);
  assert.equal(interruptions, kind === 'video' ? 1 : 0);
  assert.deepEqual((await call('list_artifacts', { projectId })).artifacts.map(({ id }: Json) => id), [artifactId]);
  assert.equal(await revisionOf(projectId), revision);

  const file = join(TEST_ROOT, `${kind}.mp4`);
  const download = await fetch(`${origin}${API_PREFIX}/artifacts/${projectId}/${artifactId}`, { headers });
  writeFileSync(file, Buffer.from(await download.arrayBuffer()));
  const frames = execFileSync(ffprobeBin(), [
    '-v', 'error', '-select_streams', 'v', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file,
  ], { encoding: 'utf8' });
  assert.equal(Number.parseInt(frames, 10), durationInFrames);
  const pcm = execFileSync(ffmpegBin(), ['-v', 'error', '-i', file, '-map', '0:a', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], { maxBuffer: 1 << 26 });
  const samples = new Int16Array(new Uint8Array(pcm).buffer);
  assert(Math.abs(samples.length / 16_000 - durationInFrames / FPS) < 0.05, `${kind}: ${samples.length / 16_000} s of sound`);
  const tones = heardTones(samples);
  assert.deepEqual(tones.map(({ word }) => word), KEPT, `${kind}: ${JSON.stringify(tones)}`);
  for (const [index, { word, start, end }] of tones.entries()) {
    assert(Math.abs(start - pages[index].start) <= 1000 / FPS + 5, `${kind}: "${word}" is heard at ${start} ms and shown at ${pages[index].start} ms`);
    assert(end - start > ((WORD_FRAMES - 1) / FPS) * 1000, `${kind}: "${word}" is cut off`);
  }
}
for (const [index, narration] of narrations.entries()) await finish(narration, placed[index]!.revision);

assert.equal(recogniserRuns().length, 5, 'nothing after that recognised speech again');
service.kill('SIGTERM');
assert.deepEqual(await once(service, 'exit'), [0, null]);
assert.doesNotMatch(serviceLog, /\[headless\]|occ1\./, 'an operation failed unexpectedly, or a token was logged');
console.log(`headless narrated.verify: ok${hasChromium ? '' : ' (pictures and exports skipped: no Chromium)'}`);
