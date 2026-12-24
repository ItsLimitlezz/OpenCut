// What the next service makes of a job whose service was killed, at every point where that can
// happen. Nothing may be done twice, and nothing may be lost without a word.
import { createTestProject, principal, TEST_ROOT, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getStoredEntry } from '../plugins/project-store.ts';
import { storeArtifact } from './artifacts.ts';
import { JOB_KINDS } from './job-kinds.ts';
import { attemptFolder, editKey, inputPath, inputStore, type Job, jobFolder, jobStore, writeResult } from './job-record.ts';
import { type Script, tracesIn } from './job-test-kinds.ts';
import { getJob, recoverJobs, replaceAttemptRunner, resumeJobs } from './jobs.ts';
import { applyEdit, requireProject } from './transaction.ts';

const caller = principal(['edit']);
const { id: projectId, revision } = await createTestProject();
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const finished = (job: Pick<Job, 'id' | 'projectId'>) => getJob(job.projectId, job.id, 60_000, new AbortController().signal);
const newTrace = () => join(TEST_ROOT, randomUUID());

/** Put a job on disk as a service that was killed during its first attempt leaves it. */
async function leave(changes: Partial<Job> = {}, script: Partial<Script> = {}): Promise<{ readonly job: Job; readonly trace: string }> {
  const request = { projectId, acts: ['finish'], trace: newTrace(), ...script } satisfies Script;
  const job: Job = {
    id: randomUUID(), projectId: request.projectId, kind: 'scripted', status: 'running', revision, createdAt: Date.now(), startedAt: Date.now(),
    createdBy: { id: 'operator', name: 'operator' }, progress: 0.5, phase: 'working', attempt: 1, interruptions: 0, request,
    tempDir: mkdtempSync(join(tmpdir(), 'occ-job-')), ...changes,
  };
  await inputStore.write({ id: job.id, projectId: job.projectId, createdAt: job.createdAt, input: request, leftovers: [] });
  mkdirSync(attemptFolder(job), { recursive: true });
  await jobStore.write(job);
  return { job, trace: request.trace };
}

async function restart(): Promise<void> {
  await recoverJobs();
  resumeJobs();
}

/** The names and automatic versions of a project's timelines, which show how often it was edited. */
async function edits(id: string): Promise<{ readonly name: string; readonly versions: number }> {
  const { doc } = await requireProject(id);
  const { value } = await getStoredEntry(`versions:${id}`);
  return { name: doc.timelines[0]!.name, versions: Array.isArray(value) ? value.length : 0 };
}

// The service is killed for real: its worker and what that started end too, and the job goes on by itself.
{
  const trace = newTrace();
  const service = join(TEST_ROOT, 'service.mts');
  const id = randomUUID();
  writeFileSync(service, `
    import ${JSON.stringify(import.meta.resolve('./job-test-kinds.ts'))};
    import { startJob } from ${JSON.stringify(import.meta.resolve('./jobs.ts'))};
    await startJob('scripted', ${JSON.stringify({ projectId, acts: ['hang', 'finish'], trace })}, ${JSON.stringify(caller)}, ${JSON.stringify(id)});
  `);
  const running = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), service], { stdio: ['ignore', 'inherit', 'inherit'] });
  process.once('exit', () => running.kill('SIGKILL'));
  while (!tracesIn(trace).length) {
    assert.equal(running.exitCode, null);
    await delay(20);
  }
  const { tempDir } = (await jobStore.read(projectId, id))!;
  running.kill('SIGKILL');
  await once(running, 'exit');
  const pids = tracesIn(trace)[0]!.split(' ').slice(1).map(Number);
  for (const end = Date.now() + 5000; pids.some((pid) => { try { return process.kill(pid, 0); } catch { return false; } });) {
    assert(Date.now() < end, 'the worker outlived its service');
    await delay(50);
  }
  await restart();
  const { status, attempt, interruptions } = await finished({ id, projectId });
  assert.deepEqual([status, attempt, interruptions, tracesIn(trace).length], ['completed', 2, 1, 2]);
  assert(!existsSync(tempDir!));
}

// The input was stored, but not yet the job: nobody has heard of it.
{
  const id = randomUUID();
  const [leftover, media] = [join(TEST_ROOT, 'copy.wav'), join(TEST_ROOT, 'kept.wav')];
  for (const file of [leftover, media]) writeWav(file);
  await inputStore.write({ id, projectId, createdAt: 1, input: {}, leftovers: [leftover] });
  const stray = join(jobFolder({ projectId, id: randomUUID() }), '1');
  mkdirSync(stray, { recursive: true });
  await restart();
  assert.deepEqual([inputPath({ projectId, id }), leftover, stray, media].map(existsSync), [false, false, false, true]);
}

// The work was done, but not what follows from it. It is not done again, and the edit is made once.
{
  const { id, revision: before } = await createTestProject('Done');
  const { job, trace } = await leave({ revision: before }, { projectId: id, rename: 'Edited' });
  await writeResult(attemptFolder(job), { result: { words: 3 } });
  await restart();
  const { status, output, attempt } = await finished(job);
  assert.deepEqual([status, output, attempt, tracesIn(trace)], ['completed', { words: 3 }, 1, []]);
  assert.deepEqual(await edits(id), { name: 'Edited', versions: 1 });
  while (existsSync(inputPath(job))) await delay(20);
  assert.equal((await getStoredEntry(editKey(job))).found, false);
}

// The edit was made, but the job still says that it runs. Meanwhile somebody else has gone on editing.
{
  const { id, revision: before } = await createTestProject('Edited');
  const { job, trace } = await leave({ revision: before, cancelRequested: true }, { projectId: id, rename: 'Edited' });
  await writeResult(attemptFolder(job), { result: { words: 3 } });
  await JOB_KINDS.get('scripted')!.commit(job, { words: 3 }, attemptFolder(job), new AbortController().signal);
  const { revision: edited } = await requireProject(id);
  await applyEdit({ projectId: id, expectedRevision: edited, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 300 } }], principal: caller });
  const { revision: latest } = await requireProject(id);
  await restart();
  const { status, output } = await finished(job);
  assert.deepEqual([status, output, tracesIn(trace)], ['completed', { words: 3 }, []], 'too late to cancel it');
  assert.equal((await requireProject(id)).revision, latest);
  assert.deepEqual(await edits(id), { name: 'Edited', versions: 2 });
}

// The project was edited before the job could: its edit is refused and not forced in.
{
  const { id, revision: before } = await createTestProject('Moved on');
  const { job } = await leave({ revision: before }, { projectId: id, rename: 'Edited' });
  await writeResult(attemptFolder(job), { result: {} });
  await applyEdit({ projectId: id, expectedRevision: before, steps: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 300 } }], principal: caller });
  const { revision: latest } = await requireProject(id);
  await restart();
  const { status, error } = await finished(job);
  assert.deepEqual([status, error!.code], ['failed', 'stale_revision']);
  assert.equal((await requireProject(id)).revision, latest);
}

// The file of an export was stored, but not the end of the job.
{
  const sourcePath = join(TEST_ROOT, 'cut.wav');
  writeWav(sourcePath);
  const { job } = await leave({ kind: 'export', name: 'cut.wav' });
  const { id } = await storeArtifact({ projectId, jobId: job.id, revision, sourcePath, name: 'cut.wav', media: { mime: 'audio/wav', ext: 'wav' } });
  await restart();
  const { status, artifactId, attempt } = await finished(job);
  assert.deepEqual([status, artifactId, attempt], ['completed', id, 1]);
}

// What must not run again: a job that was cancelled, one that has died too often, and one that may have been charged.
// One whose paid request was accepted runs again, but only follows that request.
{
  const cancelled = await leave({ cancelRequested: true });
  const hopeless = await leave({ interruptions: 2 });
  const unknown = await leave({ paid: { provider: 'fake', state: 'submitting' } });
  const accepted = await leave({ paid: { provider: 'fake', state: 'accepted', taskId: 'task-9' } });
  await restart();
  const [first, second, third, fourth] = await Promise.all([cancelled, hopeless, unknown, accepted].map(({ job }) => finished(job)));
  assert.deepEqual([first!.status, first!.error], ['cancelled', undefined]);
  assert.deepEqual([second!.error!.code, second!.error!.retryable, second!.interruptions], ['interrupted_repeatedly', false, 3]);
  assert.deepEqual([third!.error!.code, third!.error!.retryable], ['submission_unknown', false]);
  for (const { trace } of [cancelled, hopeless, unknown]) assert.deepEqual(tracesIn(trace), []);
  assert.deepEqual([fourth!.status, tracesIn(accepted.trace).slice(1)], ['completed', ['follow task-9']]);
}

// The disk is full when the job goes on. One that has paid waits for space, which another one does not.
{
  const free = await leave();
  const accepted = await leave({ paid: { provider: 'fake', state: 'accepted', taskId: 'task-9' } });
  const fullFor = new Set([free.job.id, accepted.job.id]);
  const run = replaceAttemptRunner(async (attempt) => {
    if (fullFor.delete(attempt.job.id)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return run(attempt);
  });
  await restart();
  const [first, second] = await Promise.all([free, accepted].map(({ job }) => finished(job)));
  replaceAttemptRunner(run);
  assert.deepEqual([first!.error!.code, tracesIn(free.trace)], ['storage_full', []]);
  assert.deepEqual([second!.status, second!.interruptions, tracesIn(accepted.trace).slice(1)], ['completed', 1, ['follow task-9']]);
  assert.equal(logged.splice(0).filter((line) => /disk full/.test(line)).length, 2);
}

// Jobs from a backup. The original may have gone on and paid since, so what is free is done again, a request that
// was accepted is followed, and no new one is sent, also not when the service is killed in between.
{
  const fromBackup = { status: 'queued', restoredAt: 1, tempDir: undefined } as const;
  const free = await leave(fromBackup);
  const paying = await leave(fromBackup, { acts: ['pay', 'pay'] });
  const refused = await leave({ ...fromBackup, status: 'running' });
  await writeResult(attemptFolder(refused.job), { error: { message: 'refused', code: 'paid_request_refused' } });
  const cancelled = await leave({ ...fromBackup, cancelRequested: true });
  const accepted = await leave({ ...fromBackup, paid: { provider: 'fake', state: 'accepted', taskId: 'task-9' } });
  await restart();
  const [first, second, third, fourth] = await Promise.all([free, paying, refused, accepted].map(({ job }) => finished(job)));
  assert.deepEqual([(await finished(cancelled.job)).status, tracesIn(cancelled.trace)], ['cancelled', []]);
  assert.deepEqual([first!.status, first!.interruptions], ['completed', 0]);
  for (const { error } of [second!, third!]) assert.deepEqual([error!.code, error!.retryable], ['restored_before_payment', false]);
  assert.deepEqual(tracesIn(paying.trace).filter((line) => !line.startsWith('start')), ['second request refused']);
  assert.deepEqual(tracesIn(refused.trace), []);
  assert.deepEqual([fourth!.status, tracesIn(accepted.trace).slice(1)], ['completed', ['follow task-9']]);
}

// A job of a kind that only a newer version knows is left for that version.
{
  const { job } = await leave({ kind: 'dream' });
  await restart();
  assert.equal((await jobStore.read(projectId, job.id))!.status, 'running');
  assert(existsSync(inputPath(job)));
}

assert.deepEqual(logged, []);
console.log('headless job-recovery.verify: ok');
