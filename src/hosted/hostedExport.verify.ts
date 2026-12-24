// Exports as jobs of the server: a lost answer, a cancel, a window that closes and opens again. Everything
// is real except the renderer, which finishes or fails when it is told to.
import { downloads, lost, openTestProject, sent, serve, until, setNetwork } from './hostedTest';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { artifactOperations } from '../../server/headless/operations/artifacts';
import { jobOperations } from '../../server/headless/operations/jobs';
import { type Job, type TaskError, writeResult } from '../../server/headless/job-record';
import type { Attempt } from '../../server/headless/job-runner';
import { replaceAttemptRunner, stopJobs } from '../../server/headless/jobs';
import { outputFile } from '../../server/headless/kinds/export';
import { createExportFailure } from '../export/exportFailure';
import { createExportJobStore } from '../export/backgroundExportStore';
import type { UseExportWorkflowOptions } from '../export/exportWorkflowTypes';
import { t } from '../i18n/locale';
import { registerStorageSaveBarrier } from '../persist/storageRelocation';
import { deleteHostedExport, listHostedExports, recoverHostedExports, startHostedExport } from './hostedExport';

interface Render {
  update: Attempt['onProgress'];
  complete(): Promise<void>;
  fail(error: TaskError): Promise<void>;
}
const renders = new Map<string, Render>();
replaceAttemptRunner(({ job: { id }, folder, signal, onProgress }) => new Promise((resolve) => {
  const end = async (result: Parameters<typeof writeResult>[1]) => {
    await writeResult(folder, result);
    resolve({ exit: 'exit code 0' });
  };
  renders.set(id, {
    update: onProgress,
    complete() {
      writeFileSync(outputFile(folder, 'h264'), `video of ${id}`);
      return end({ result: { codec: 'h264' } });
    },
    fail: (error) => end({ error }),
  });
  signal.addEventListener('abort', () => resolve({ exit: 'SIGKILL' }));
}));
process.env.CC_REMOTION_BUNDLE = 'prebuilt'; // Nothing has to be built.

const projectId = await openTestProject();
const call = serve([...jobOperations, ...artifactOperations]);
const jobs = async () => (await call('list_jobs', { projectId })).jobs as unknown as Job[];
const options = {
  projectId, base: 'First cut', tab: 'video', codec: 'h264', resolution: '720p', fps: 25, state: { fps: 30 },
} as unknown as UseExportWorkflowOptions;
const store = createExportJobStore();
const shown = (id: string, from = store) => from.getSnapshot().jobs.find((job) => job.id === id)!;
const start = () => startHostedExport(options, store, t);
const count = (name: string) => sent.filter((request) => request.name === name).length;

// It starts once although the first answer gets lost, shows how far it is, and downloads the file.
let finished: string;
{
  let first = true;
  setNetwork(async ({ name }, answer) => {
    const response = await answer();
    if (name === 'start_export' && first) { first = false; lost(); }
    return response;
  });
  finished = start();
  assert.equal(shown(finished).label, 'First cut.mp4');
  const render = await until(() => renders.get(finished));
  await until(() => count('get_job') > 1);
  const [job, ...others] = await jobs();
  assert.deepEqual([job!.id, job!.name, others], [finished, 'First cut.mp4', []]);
  assert.equal(count('start_export'), 2);
  assert.deepEqual([sent[0]!.args.resolution, sent[0]!.args.fps], ['720p', 25]);

  render.update({ phase: 'rendering', progress: 0.5, processedFrames: 25, totalFrames: 50 });
  await until(() => shown(finished).progress.percent === 50);
  assert.deepEqual([shown(finished).progress.phase, shown(finished).progress.processedFrames], ['rendering', 25]);

  // The time goes on while the server has nothing new to say.
  const { clock } = shown(finished);
  await until(() => shown(finished).clock > clock + 900);

  // The network goes: the person hears that the export goes on, and then it does.
  setNetwork(lost);
  await until(() => shown(finished).progress.detail);
  assert.equal(shown(finished).progress.phase, 'rendering');
  setNetwork();
  await render.complete();
  await until(() => shown(finished).progress.phase === 'completed');
  assert.equal(shown(finished).progress.processedFrames, 50, 'all of them, whatever the last answer before the end said');
  assert.equal(shown(finished).busy, null);
  const [file] = await listHostedExports(projectId);
  assert.equal(file!.name, 'First cut.mp4');
  assert.deepEqual(downloads, [file!.downloadPath]);
}

// Cancelling stops the server too, also when it only just heard of the export.
{
  setNetwork();
  const running = start();
  await until(() => renders.get(running));
  store.cancel(running);
  assert.equal(shown(running).progress.phase, 'cancelled');
  await until(async () => (await jobs()).find(({ id }) => id === running)!.status === 'cancelled');

  setNetwork(async ({ name }, answer) => {
    const response = await answer();
    return name === 'start_export' ? new Promise(() => {}) : response;
  });
  const starting = start();
  await until(async () => (await jobs()).some(({ id }) => id === starting));
  store.cancel(starting);
  await until(async () => (await jobs()).find(({ id }) => id === starting)!.status === 'cancelled');
  assert.equal(downloads.length, 1);
}

// The window closes. The next one shows what still runs, and its file afterwards.
{
  setNetwork();
  const running = start();
  const render = await until(() => renders.get(running));
  const nextWindow = createExportJobStore();
  await recoverHostedExports(projectId, nextWindow, t, new AbortController().signal);
  assert.deepEqual(nextWindow.getSnapshot().jobs.map(({ id, label }) => [id, label]), [[running, 'First cut.mp4']]);
  render.update({ phase: 'rendering', progress: 0.4 });
  await until(() => shown(running, nextWindow).progress.percent === 40);
  await render.complete();
  await until(() => shown(running, nextWindow).progress.phase === 'completed');
  await until(() => shown(running).progress.phase === 'completed');
  assert.equal(downloads.length, 2, 'only the window that asked for it downloads it');

  const files = await listHostedExports(projectId);
  assert.equal(files.length, 2);
  await deleteHostedExport(projectId, files[0]!.id);
  assert.deepEqual((await listHostedExports(projectId)).map(({ id }) => id), [files[1]!.id]);
}

// A failure says why, in the words of the server.
{
  const failing = start();
  const render = await until(() => renders.get(failing));
  const failure = createExportFailure({ stage: 'render', code: 'render_failed', retryable: false, message: 'broken' });
  await render.fail({ message: failure.message, failure });
  await until(() => shown(failing).progress.phase === 'failed');
  const { error } = (await jobs()).find(({ id }) => id === failing)!;
  assert.equal(shown(failing).error, error!.message);
}

// The server exports what it has, so nothing starts while a change is not there.
{
  setNetwork();
  const unregister = registerStorageSaveBarrier(async () => false);
  const early = start();
  await until(() => shown(early).progress.phase === 'failed');
  assert.equal(shown(early).error, t('最近的修改尚未保存到服务器，因此没有开始导出。请等待保存完成后重试。'));
  assert.equal(count('start_export'), 0);
  unregister();
}

await stopJobs();
console.log('hostedExport.verify: ok');
