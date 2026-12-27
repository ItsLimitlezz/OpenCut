// Jobs with real workers: what a worker may see, and that neither its death, nor its hunger,
// nor a cancellation leaves anything running or lets a paid request be sent twice.
import { createTestProject, principal, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ATTEMPT_ENV, killProcesses } from './job-processes.ts';
import { inputPath, type Job, jobFolder, jobStore } from './job-record.ts';
import type { StartMessage } from './job-runner.ts';
import { type Script, tracesIn } from './job-test-kinds.ts';
import { cancelJob, getJob, startJob } from './jobs.ts';

const caller = principal(['edit']);
const { id: projectId } = await createTestProject();
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };
process.env.OPENAI_API_KEY = 'secret';

interface Run { readonly job: Job; readonly trace: string }
async function start(acts: Script['acts'], kind = 'scripted'): Promise<Run> {
  const trace = join(TEST_ROOT, randomUUID());
  return { trace, job: await startJob(kind, { projectId, acts, trace }, caller) };
}
const read = ({ job }: Run, waitMs = 60_000) => getJob(projectId, job.id, waitMs, new AbortController().signal);

const isAlive = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};
/** Fails unless everything that the attempts started, and where they worked, is gone. */
async function assertGone({ job, trace }: Run): Promise<void> {
  const pids = tracesIn(trace).flatMap((line) => (/^start (.*)/.exec(line)?.[1] ?? '').split(' ').filter(Boolean).map(Number));
  for (const end = Date.now() + 5000; ;) {
    const left = [...pids.filter(isAlive), ...[inputPath(job), jobFolder(job)].filter(existsSync)];
    if (!left.length) break;
    assert(Date.now() < end, `still there: ${left}`);
    await delay(50);
  }
}
const steps = ({ trace }: Run) => tracesIn(trace).map((line) => line.replace(/^start.*/, 'start'));

// The worker works in a folder of its own, without the credentials of the service.
{
  const run = await start(['finish']);
  const { status, output, attempt, error } = await read(run);
  assert.equal(status, 'completed', JSON.stringify(error));
  assert.deepEqual([attempt, output!.secrets], [1, [null, null]]);
  if (process.platform === 'linux') assert.equal(output!.oom, '500', 'the kernel should take the worker before the service');
  assert.match(output!.tmpdir as string, /occ-job-/);
  assert(!existsSync(output!.tmpdir as string));
  await assertGone(run);
}

// An error that the task reports is final. A worker that dies is replaced.
{
  const [throws, dies] = [await start(['throw']), await start(['die', 'finish'])];
  assert.deepEqual((await read(throws)).error, { code: 'task_failed', message: 'the task failed', retryable: false });
  const { status, attempt, interruptions } = await read(dies);
  assert.deepEqual([status, attempt, interruptions], ['completed', 2, 1]);
  assert(logged.some((line) => line.includes(`the worker of job ${dies.job.id} died: SIGKILL`)));
  await Promise.all([throws, dies].map(assertGone));
}

// A cancelled worker ends at once, with everything it started, and the next job gets its turn.
{
  const hangs = await start(['hang']);
  const next = await start(['finish']);
  while (!tracesIn(hangs.trace).length) await delay(20);
  assert.equal((await read(next, 0)).status, 'queued', 'one at a time');
  // Somebody sets the clock of the server. That is not a reason to stop it.
  const { now } = Date;
  Date.now = () => now() + 24 * 60 * 60_000;
  await delay(3000);
  Date.now = now;
  assert.equal((await read(hangs, 0)).status, 'running');
  const { tempDir } = (await jobStore.read(projectId, hangs.job.id))!;
  const asked = Date.now();
  assert.equal((await cancelJob(projectId, hangs.job.id, caller)).status, 'cancelled');
  assert(Date.now() - asked < 5000);
  assert(!existsSync(tempDir!));
  await assertGone(hangs);
  assert.equal((await read(next)).status, 'completed');
}

// A worker whose service died while it was still loading does nothing.
{
  const trace = join(TEST_ROOT, randomUUID());
  const input = join(TEST_ROOT, 'input.json');
  writeFileSync(input, JSON.stringify({ input: { projectId, acts: ['finish'], trace } satisfies Script }));
  const worker = fork(new URL('./job-worker.ts', import.meta.url));
  worker.send({ kind: 'scripted', inputPath: input, folder: TEST_ROOT, tempDir: TEST_ROOT } satisfies StartMessage, () => worker.disconnect());
  assert.deepEqual(await once(worker, 'exit'), [1, null]);
  assert.deepEqual(tracesIn(trace), []);
}

// A worker can be killed while it ends the others. The service then still finds the rest, also what hides
// its environment as the children of Chromium do.
if (process.platform === 'linux') {
  const tempDir = join(TEST_ROOT, randomUUID());
  const browser = spawn('sh', ['-c', 'env -i sleep 600 & echo $!; wait'], { env: { ...process.env, [ATTEMPT_ENV]: tempDir }, stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(browser.stdout!, 'data');
  const child = Number(String(line));
  while (readFileSync(`/proc/${child}/comm`, 'utf8') !== 'sleep\n') await delay(20);
  const { kill } = process;
  let kills = 0;
  process.kill = (pid, signal) => (signal === 'SIGKILL' && ++kills > 1) || kill.call(process, pid, signal);
  await killProcesses(tempDir);
  process.kill = kill;
  assert.equal(kills, 2);
  await killProcesses(tempDir);
  for (const end = Date.now() + 5000; [browser.pid!, child].some(isAlive);) {
    if (Date.now() > end) {
      process.kill(child, 'SIGKILL');
      assert.fail('a child of the browser stayed');
    }
    await delay(50);
  }
}

// Too long without news, too much memory or too little disk space: stopped, and not tried again.
for (const [kind, act, code] of [
  ['hasty', 'hang', 'job_timeout'],
  ['roomy', 'hang', 'storage_full'],
  // Elsewhere nobody measures it.
  ...(process.platform === 'linux' ? [['small', 'allocate', 'job_memory_limit'] as const] : []),
] as const) {
  const run = await start([act, 'finish'], kind);
  const { status, error, attempt } = await read(run);
  assert.deepEqual([status, error?.code, attempt], ['failed', code, 1]);
  await assertGone(run);
}

// A paid request is sent once, wherever the worker dies.
{
  const [pays, unknown, accepted] = [await start(['pay']), await start(['die-submitting', 'pay']), await start(['die-accepted', 'pay'])];
  assert.equal((await read(pays)).status, 'completed');
  assert.deepEqual(steps(pays), ['start', 'second request refused', 'request']);
  const { status, error } = await read(unknown);
  assert.deepEqual([status, error!.code, error!.retryable], ['failed', 'submission_unknown', false]);
  assert.deepEqual(steps(unknown), ['start', 'second request refused', 'request']);
  const followed = await read(accepted);
  assert.deepEqual([followed.status, followed.attempt], ['completed', 2]);
  assert.deepEqual(steps(accepted), ['start', 'second request refused', 'request', 'start', 'follow task-1']);
}

// Installing an update replaces the worker's file while the service runs.
{
  process.env.OCC_BUILD_ID = 'newer';
  const run = await start(['finish']);
  const { status, error } = await read(run);
  assert.deepEqual([status, error!.code, tracesIn(run.trace)], ['failed', 'service_outdated', []]);
}

const expected = /worker of job .* died|job .* failed: Error/;
assert.deepEqual(logged.filter((line) => !expected.test(line)), []);
console.log('headless job-runner.verify: ok');
