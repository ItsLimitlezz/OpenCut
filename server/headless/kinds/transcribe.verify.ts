// Transcriptions in real workers, with a stand-in for whisper.cpp: what is refused at once, what
// may happen to the project and the file meanwhile, and what a stop, a crash or a cancel leaves.
import { principal, refused, TEST_ROOT } from '../test-library.ts';
import { holdRecogniser, recogniserRuns } from '../test-speech.ts';
import { writeSpeech } from '../test-tones.ts';
import { clipOf, narrated, recording, spoken } from '../test-narration.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sourceRevisionOf } from '../../../src/editor/mediaSourceRevision.ts';
import type { MediaAsset, ProjectDoc } from '../../../src/editor/types.ts';
import { claimOfflineProjectOwnership, releaseProjectEditOwnership } from '../../external-agent/project-edit-ownership.ts';
import { ffmpegBin } from '../../media-binaries.ts';
import { uploadDir } from '../../media-dir.ts';
import { getStoredEntry, setStoredEntry } from '../../plugins/project-store.ts';
import type { JsonObject } from '../contract.ts';
import { killProcesses } from '../job-processes.ts';
import { attemptFolder, editKey, inputStore, type Job, jobFolder, jobStore, writeResult } from '../job-record.ts';
import { recoverJobs, resumeJobs, stopJobs } from '../jobs.ts';
import { transcribeKind } from './transcribe.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

// The pause of eleven seconds makes it two parts, and the first one is the longer.
const SCRIPT = 'welcome@15 everyone@30 today@45 goodbye@390';
const WORDS = [['welcome', 500], ['everyone', 1000], ['today', 1500], ['goodbye', 13_000]];
mkdirSync(uploadDir(), { recursive: true });
const upload = (name: string) => join(uploadDir(), name);
const speak = (name = 'voice', script = SCRIPT) => writeSpeech(upload(name), script, 420);
speak();

type Project = Awaited<ReturnType<typeof narrated>>;
const voice = recording(undefined, 'audio');
const start = async ({ call }: Project, args: JsonObject = {}) => (await call('start_transcription', { assetId: 'voice', ...args })).job as Job;
const read = async ({ call }: Project, { id }: Pick<Job, 'id'>, waitSeconds = 0) => (await call('get_job', { jobId: id, waitSeconds }, 'read')).job as Job;
async function end(project: Project, job: Pick<Job, 'id'>): Promise<Job> {
  for (;;) {
    const current = await read(project, job, 55);
    if (!['queued', 'running'].includes(current.status)) return current;
  }
}
async function until(what: string, isTrue: () => boolean | Promise<boolean>): Promise<void> {
  for (const limit = Date.now() + 60_000; !await isTrue(); await delay(20)) assert(Date.now() < limit, `never happened: ${what}`);
}
const running = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};
/** Resolves with the process once the recogniser hears these words, after `known` runs. */
async function recognising(words: string, known: number): Promise<number> {
  await until(`"${words}" is being recognised`, () => recogniserRuns().slice(known).some((run) => run.words === words));
  return recogniserRuns().slice(known).find((run) => run.words === words)!.pid;
}
const assetOf = async (project: Project) => (await project.stored()).doc.assets.find(({ id }) => id === 'voice');
const versions = async ({ id }: Project) => ((await getStoredEntry(`versions:${id}`)).value as unknown[] | undefined ?? []).length;
/** Changes the project without the API, as the editor or `occ` may. */
async function change({ id, stored }: Project, assets: (all: MediaAsset[]) => MediaAsset[]): Promise<void> {
  const { doc } = await stored();
  await setStoredEntry(`project:${id}`, { ...doc, assets: assets(doc.assets) } satisfies ProjectDoc);
}
async function assertTranscribed(project: Project, { output }: Job): Promise<void> {
  const { transcript, transcriptGenerationId, transcribeStatus } = (await assetOf(project))!;
  assert.deepEqual(transcript!.map(({ text }) => text), WORDS.map(([text]) => text));
  for (const [index, [text, ms]] of WORDS.entries()) {
    assert(Math.abs(transcript![index]!.start - Number(ms)) <= 15, `"${text}" is at ${transcript![index]!.start} ms`);
  }
  assert.equal(transcribeStatus, 'done');
  assert.deepEqual(output, { assetId: 'voice', words: 4, transcriptGenerationId, language: 'en', model: 'tiny', durationMs: 14_000 });
}

// Refused before there is a job.
{
  execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=32x32:r=5:d=1', '-c:v', 'mpeg4', '-f', 'mp4', upload('mute')]);
  writeFileSync(upload('broken'), 'no media');
  const known = recording(spoken('hello 0-9'), 'audio', 'known');
  const project = await narrated([
    voice, known, recording(undefined, 'audio', 'lost'), recording(undefined, 'video', 'mute'), recording(undefined, 'audio', 'broken'),
    { id: 'photo', kind: 'image', name: 'photo.png', src: '/media/uploads/photo', durationInFrames: 30 },
    { ...recording(undefined, 'audio', 'elsewhere'), src: 'https://example.com/voice.wav' },
  ], []);
  await refused(start(project, { assetId: 'gone' }), 'not_found', /list_assets/);
  await refused(start(project, { assetId: 'photo' }), 'transcription_rejected', /its kind is "image"/);
  await refused(start(project, { assetId: 'mute' }), 'transcription_rejected', /"mute\.mp4" has no sound/);
  await refused(start(project, { assetId: 'lost' }), 'transcription_rejected', /missing/);
  await refused(start(project, { assetId: 'elsewhere' }), 'transcription_rejected', /missing/);
  await refused(start(project, { assetId: 'broken' }), 'transcription_rejected', /cannot be read/);
  await refused(start(project, { assetId: 'known' }), 'conflict', /already has a transcript.*replace/);
  await refused(start(project, { language: 'English' }), 'invalid_request', /language/);
  await refused(project.call('start_transcription', { assetId: 'voice' }, 'export'), 'forbidden', /"edit"/);
  // Not the fault of the file, so nobody is told to import another one.
  writeFileSync(join(TEST_ROOT, 'ffprobe'), '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
  process.env.OPENCHATCUT_FFPROBE = join(TEST_ROOT, 'ffprobe');
  await refused(start(project), 'internal');
  delete process.env.OPENCHATCUT_FFPROBE;
  assert.match(logged.splice(0).join(), /stopped by SIGKILL/);
  process.env.OPENCHATCUT_ASR_MODEL = 'base';
  await refused(start(project), 'transcription_rejected', /no speech model.*occ doctor/);
  process.env.OPENCHATCUT_ASR_MODEL = 'tiny';
  assert.deepEqual((await project.call('list_jobs', {}, 'read')).jobs, []);
}

// The project is edited meanwhile, and both the edit and the words are kept. Asked again, it is one job.
{
  const project = await narrated([voice], [clipOf(voice, {})]);
  const release = holdRecogniser('goodbye');
  const requestId = randomUUID();
  const [job] = await Promise.all([
    start(project, { requestId }),
    refused(start(project), 'conflict', new RegExp(`${requestId} already transcribes`)),
  ]);
  assert.deepEqual([job.id, job.kind, job.assetId, job.output], [requestId, 'transcribe', 'voice', undefined]);
  await recognising('goodbye', 0);
  const { phase, progress } = await read(project, job);
  assert.equal(phase, 'recognition');
  assert(progress > 0.5 && progress < 1, `${progress} after the longer part and before the other`);
  assert.equal((await start(project, { requestId })).id, requestId);
  await project.edit('move_item', { itemId: 'voice', startFrame: 60 });
  assert.deepEqual((await project.call('list_assets', {}, 'read') as any).assets[0].transcribed, undefined);
  release();
  const done = await end(project, job);
  assert.deepEqual([done.status, done.attempt], ['completed', 1], JSON.stringify(done.error));
  await assertTranscribed(project, done);
  assert.equal((await project.call('list_assets', {}, 'read') as any).assets[0].transcribed, true);
  const [clip] = await project.items();
  assert.deepEqual([clip!.startFrame, clip!.transcript], [60, undefined], 'the clip gets its words with an edit');
  assert.equal(await versions(project), 2);
  assert.equal((await start(project, { requestId })).status, 'completed');
  await until('its files are gone', () => !existsSync(jobFolder(done)));

  // Again only when that is wanted. A clip keeps the words that it had.
  await project.edit('transcribe_track');
  const before = (await assetOf(project))!.transcriptGenerationId;
  await refused(start(project), 'conflict', /replace/);
  const again = await start(project, { replace: true, language: 'pt-BR' });
  assert.equal((await start(project, { requestId })).id, requestId, 'a repeated request gets its own job, whatever runs now');
  assert.equal((await end(project, again)).output!.language, 'pt');
  assert.notEqual((await assetOf(project))!.transcriptGenerationId, before);
  assert.equal((await project.items())[0]!.transcriptGenerationId, before);
}

// The worker dies in the second part. The first one is not recognised again.
{
  const project = await narrated([voice], []);
  const known = recogniserRuns().length;
  const release = holdRecogniser('goodbye');
  const job = await start(project);
  const pid = await recognising('goodbye', known);
  await killProcesses((await jobStore.read(project.id, job.id))!.tempDir!);
  await until('whisper.cpp is gone', () => !running(pid));
  release();
  const done = await end(project, job);
  assert.deepEqual([done.status, done.attempt, done.interruptions], ['completed', 2, 1]);
  await assertTranscribed(project, done);
  assert.deepEqual(recogniserRuns().slice(known).map(({ words }) => words), ['welcome everyone today', 'goodbye', 'goodbye']);
  assert.equal(await versions(project), 1);
}

// Cancelled: whisper.cpp ends, and nothing is stored.
{
  const project = await narrated([voice], []);
  const known = recogniserRuns().length;
  const release = holdRecogniser('welcome');
  const job = await start(project);
  const pid = await recognising('welcome everyone today', known);
  await refused(project.call('cancel_job', { jobId: job.id }, 'export'), 'forbidden', /"edit"/);
  assert.equal(((await project.call('cancel_job', { jobId: job.id })).job as Job).status, 'cancelled');
  await until('whisper.cpp and the files are gone', () => !running(pid) && !existsSync(jobFolder(job)));
  assert.equal((await assetOf(project))!.transcript, undefined);
  release();
}

// The asset is removed, gets another file, gets words from somebody else, or its file is written anew.
for (const [code, happens] of [
  ['asset_removed', (project: Project) => change(project, () => [])],
  ['source_changed', (project: Project) => change(project, ([asset]) => [{ ...asset!, sourceContentHash: 'b'.repeat(64) }])],
  ['source_changed', async () => { utimesSync(upload('voice'), 1, 1); }],
  ['transcript_exists', (project: Project) => change(project, ([asset]) => [{ ...asset!, transcript: spoken('mine 0-9') }])],
] as const) {
  const project = await narrated([voice], []);
  const known = recogniserRuns().length;
  const release = holdRecogniser('goodbye');
  const job = await start(project);
  await recognising('goodbye', known);
  await happens(project);
  const { revision } = await project.stored();
  release();
  const { status, error } = await end(project, job);
  assert.deepEqual([status, error!.code, error!.retryable], ['failed', code, code === 'source_changed'], error!.message);
  assert.equal((await project.stored()).revision, revision);
}

// A failure of the recogniser is told without the folders of the server.
{
  const failed = transcribeKind.failure({ message: `ffmpeg failed (1): ${upload('voice')}: bad`, code: 'recognition_failed' });
  assert.deepEqual(failed, { code: 'recognition_failed', message: 'ffmpeg failed (1): …/voice: bad', retryable: true });
  assert.deepEqual([transcribeKind.failure({ message: 'x', code: 'unknown_language' }).retryable, transcribeKind.failure({ message: 'x' }).code], [false, 'transcription_failed']);
  assert.equal(transcribeKind.failure({ message: 'x', code: 'ENOSPC' }).code, 'storage_full');
}

// Somebody is editing when the words are ready. They wait, also through a restart, or until they are cancelled.
for (const isCancelled of [false, true]) {
  const project = await narrated([voice], []);
  const other = await narrated([], []);
  const claimed = await claimOfflineProjectOwnership(project.id, 'somebody');
  assert(claimed.status === 'claimed');
  const known = recogniserRuns().length;
  const job = await start(project);
  await until('the words are ready', async () => existsSync(join(attemptFolder((await jobStore.read(project.id, job.id))!), 'result.json')));
  await delay(300);
  assert.equal((await read(project, job)).status, 'running');
  if (isCancelled) {
    assert.equal(((await project.call('cancel_job', { jobId: job.id })).job as Job).status, 'cancelled');
    assert.equal((await assetOf(project))!.transcript, undefined);
    continue;
  }
  await stopJobs();
  assert.equal((await jobStore.read(project.id, job.id))!.status, 'queued');
  // The next service does not let the others wait for it.
  const waiting: Job = { ...(await jobStore.read(project.id, job.id))!, id: randomUUID(), projectId: other.id, createdAt: Date.now(), request: { projectId: other.id, assetId: 'gone' } };
  await inputStore.write({ id: waiting.id, projectId: other.id, createdAt: 1, input: {}, leftovers: [] });
  mkdirSync(attemptFolder(waiting), { recursive: true });
  await writeResult(attemptFolder(waiting), { result: { words: [], sourceRevision: 'none' } });
  await jobStore.write(waiting);
  await recoverJobs();
  resumeJobs();
  assert.equal((await end(other, waiting)).error!.code, 'asset_removed');
  assert.equal((await read(project, job)).status, 'queued');
  await releaseProjectEditOwnership(claimed.claim);
  const done = await end(project, job);
  assert.deepEqual([done.status, done.attempt, done.interruptions], ['completed', 1, 0]);
  await assertTranscribed(project, done);
  assert.equal(recogniserRuns().length - known, 2);
  assert.equal(await versions(project), 1);
}

// The service dies after it stored the words and before it noted that. They are not stored twice.
{
  const project = await narrated([voice], []);
  const { doc, revision } = await project.stored();
  const id = randomUUID();
  const job: Job = {
    id, projectId: project.id, kind: 'transcribe', status: 'running', revision, createdAt: Date.now(), createdBy: principal([]), assetId: 'voice',
    progress: 1, attempt: 1, interruptions: 0, request: { projectId: project.id, assetId: 'voice', replace: true },
  };
  const result = { words: spoken('hello 0-9'), language: 'en', model: 'tiny', durationMs: 300, sourceRevision: sourceRevisionOf(doc.assets[0]!) };
  await inputStore.write({ id, projectId: project.id, createdAt: 1, input: {}, leftovers: [] });
  mkdirSync(attemptFolder(job), { recursive: true });
  await writeResult(attemptFolder(job), { result });
  await jobStore.write(job);
  const outcome = await transcribeKind.commit(job, result, attemptFolder(job), new AbortController().signal);
  const after = await project.stored();
  await recoverJobs();
  resumeJobs();
  const { status, output } = await end(project, job);
  assert.deepEqual({ status, output }, outcome);
  assert.equal((await project.stored()).revision, after.revision);
  assert.equal(await versions(project), 1);
  await until('the note is gone', async () => !(await getStoredEntry(editKey(job))).found);
}

// Nobody speaks: that is an answer too.
{
  speak('voice', '');
  const project = await narrated([voice], [clipOf(voice, {})]);
  const known = recogniserRuns().length;
  const { status, output } = await end(project, await start(project));
  assert.deepEqual([status, output!.words, output!.language, recogniserRuns().length], ['completed', 0, 'auto', known]);
  await refused(start(project), 'conflict', /already/);
  assert.deepEqual((await project.edit('transcribe_track')).skipped, [{ itemId: 'voice', reason: 'no-speech' }]);
}

assert.deepEqual(logged.filter((line) => !line.includes('the worker of job') && !/job \S+ failed: Error: The media file was changed/.test(line)), []);
console.log('headless transcribe.verify: ok');
