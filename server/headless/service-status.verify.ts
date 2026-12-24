// When the service counts as ready, what it tells about its jobs, how many it takes for all projects
// together, and that an export is refused if either of its two disks has too little room.
import { contextFor, createTestProject, principal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { closeSqliteProjectStore, storePath } from '../storage/sqlite-store.ts';
import { rejectAction, requestAction } from './agent-actions.ts';
import { answerQuestion, askQuestion } from './agent-questions.ts';
import './agent-test-actions.ts';
import { OPERATOR } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import type { Job } from './job-record.ts';
import { recoverJobs, replaceAttemptRunner, resumeJobs, startJob, stopJobs } from './jobs.ts';
import { jobOperations } from './operations/jobs.ts';
import { serviceOperations } from './operations/service.ts';
import { createProposal, rejectProposal } from './proposals.ts';
import { readiness, type ServiceStatus } from './service-status.ts';

const GIB = 1024 ** 3;
const LIBRARY = `${TEST_ROOT}/library`;
const dispatcher = createDispatcher([...serviceOperations, ...jobOperations]);
const caller = principal(['export', 'operate', 'read']);
const status = async (as = caller) => await dispatcher.dispatch('get_service_status', {}, contextFor(as)) as unknown as ServiceStatus;
const start = async (projectId: string) => (await dispatcher.dispatch('start_export', { projectId }, contextFor(caller))).job as Job;
const cancel = ({ projectId, id: jobId }: Job) => dispatcher.dispatch('cancel_job', { projectId, jobId }, contextFor(caller));
mkdirSync(uploadDir(), { recursive: true });

/** What each folder has free. Every module of the service asks the file system through this. */
const free = { library: 50 * GIB, media: 40 * GIB, temporary: 30 * GIB };
const { statfs } = files;
files.statfs = (async (path: string) => {
  const room = ({ [LIBRARY]: free.library, [uploadDir()]: free.media, [tmpdir()]: free.temporary })[path];
  return room === undefined ? statfs(path) : { bavail: room / 4096, bsize: 4096 };
}) as typeof files.statfs;
syncBuiltinESMExports();

const failing = async () => (await readiness()).checks.filter(({ ok }) => !ok).map(({ name }) => name);
const project = await createTestProject();

// Ready, and what the operator sees.
{
  const { version, uptimeSeconds, limits, ...rest } = await status();
  assert.deepEqual(rest, {
    ok: true,
    checks: ['database', 'storage', 'disk'].map((name) => ({ name, ok: true })),
    freeDiskBytes: free,
    jobs: { running: 0, queued: 0, unfinished: [] },
    waiting: { approvals: 0, questions: 0 },
    modelProviders: [],
  });
  assert.match(version, /^\d+\.\d+/);
  assert(Number.isInteger(uptimeSeconds));
  assert.deepEqual([limits.unfinishedJobs, limits.unfinishedJobsPerProject, limits.activeExports, limits.attemptSeconds, limits.minFreeDiskBytes], [50, 20, 1, 43_200, GIB]);
  assert(limits.jobMemoryBytes > 0);
  assert.equal((await status(OPERATOR)).ok, true);
  await refused(status(principal(['read', 'edit', 'export'])), 'forbidden', /"operate" scope/);
  await refused(status(principal(['operate'], project.id)), 'forbidden', /limited to one project/);
}

// What agent runs wait for, in all projects, until somebody decides or answers.
{
  const agent = principal(['propose']);
  const other = await createTestProject('Asking');
  const requests = [];
  for (const { id: projectId, revision } of [project, other]) {
    const call = { projectId, revision, runId: 'run-1', toolCallId: 'call-1', principal: agent };
    requests.push(await requestAction({ ...call, tool: 'fake_post', policy: { paid: 'deny', upload: 'ask' }, input: { provider: '', prompt: 'x', act: 'accept' } }));
  }
  const question = await askQuestion({ projectId: other.id, runId: 'run-1', toolCallId: 'call-2', principal: agent, form: { fields: [{ id: 'tone', label: 'Which tone?' }] } });
  const proposal = await createProposal({
    projectId: other.id, expectedRevision: other.revision, summary: 'Move it', principal: agent,
    edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame: 90 } }],
  });
  assert.deepEqual((await status()).waiting, { approvals: 3, questions: 1 });

  // Nobody can decide about a project in the trash.
  const listed = (await getStoredEntry('projects')).value as Array<{ readonly id: string }>;
  await setStoredEntry('projects', listed.map((meta) => (meta.id === other.id ? { ...meta, deletedAt: 1 } : meta)));
  assert.deepEqual((await status()).waiting, { approvals: 1, questions: 0 });
  await setStoredEntry('projects', listed);

  // Whoever asks because something is broken still gets an answer.
  if (process.getuid?.() !== 0) {
    const folder = `${LIBRARY}/headless/questions/${other.id}`;
    const { error: print } = console;
    const logged: string[] = [];
    console.error = (what: string) => { logged.push(what); };
    chmodSync(folder, 0);
    const [{ ok, waiting }] = [await status(), await status()];
    chmodSync(folder, 0o700);
    console.error = print;
    assert.deepEqual([ok, waiting], [true, null]);
    assert.deepEqual(logged, ['[headless] could not count what waits for somebody:'], 'the log has the reason, once');
  }

  for (const { projectId, id } of requests) await rejectAction(projectId, id, caller);
  await rejectProposal(other.id, proposal.id, caller);
  await answerQuestion(other.id, question.id, { message: 'Calm' }, caller);
  assert.deepEqual((await status()).waiting, { approvals: 0, questions: 0 });
}

// Not ready: each of the disks, the folders and the database counts.
for (const disk of ['library', 'media', 'temporary'] as const) {
  const before = free[disk];
  free[disk] = GIB - 4096;
  const { ok, checks } = await status();
  assert.deepEqual([ok, checks.filter((check) => !check.ok).map(({ name }) => name)], [false, ['disk']], disk);
  assert.match(checks[2]!.hint!, /1 GiB/);
  free[disk] = before;
}
if (process.getuid?.() !== 0) { // Root may write everywhere.
  for (const folder of [LIBRARY, uploadDir()]) {
    chmodSync(folder, 0o500);
    assert.deepEqual(await failing(), ['storage'], folder);
    chmodSync(folder, 0o700);
  }
}
const { error: print } = console;
const logged: string[] = [];
console.error = (what: string) => { logged.push(what); };
closeSqliteProjectStore();
renameSync(storePath(), `${storePath()}.kept`);
writeFileSync(storePath(), 'not a database, and long enough to be looked at');
assert.deepEqual([await failing(), await failing()], [['database'], ['database']]);
assert.deepEqual(logged, ['[headless] not ready, because the check "database" failed:'], 'the log has the reason, once');
renameSync(`${storePath()}.kept`, storePath());
assert.deepEqual(await failing(), [], 'it recovers by itself');
console.error = print;

// The frames go to one disk and the file to the other, so both need room before a job is accepted.
{
  const before = { ...free };
  for (const [disk, message] of [['temporary', /for this export/], ['library', /for the exported file/]] as const) {
    free[disk] = GIB / 2;
    await refused(start(project.id), 'storage_full', message);
    Object.assign(free, before);
  }
  assert.equal((await status()).jobs.unfinished.length, 0);
}

// One project cannot have every place, and all together have a limit too.
{
  replaceAttemptRunner(({ signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve({ exit: 'SIGKILL' })); }));
  process.env.CC_REMOTION_BUNDLE = 'prebuilt';
  const projects = [project, await createTestProject('Second'), await createTestProject('Third'), await createTestProject('Fourth')];
  const jobs: Job[] = [];
  for (const [index, { id }] of projects.slice(0, 3).entries()) {
    for (let count = 0; count < [20, 20, 10][index]!; count += 1) jobs.push(await start(id));
  }
  await refused(start(projects[0]!.id), 'conflict', /This project already has 20/);
  await refused(start(projects[3]!.id), 'conflict', /The service already has 50/);
  assert.equal((await startJob('export', { projectId: project.id }, caller, jobs[0]!.id)).id, jobs[0]!.id, 'a repeated request finds its job');
  const { jobs: { running, queued, unfinished } } = await status();
  assert.deepEqual([running, queued], [1, 49]);
  assert.deepEqual(unfinished.map(({ id }) => id), jobs.map(({ id }) => id));
  assert.deepEqual(unfinished[1], {
    id: jobs[1]!.id, projectId: project.id, kind: 'export', status: 'queued', progress: 0, createdAt: jobs[1]!.createdAt, createdBy: { id: caller.id, name: caller.name },
  });

  await cancel(jobs.pop()!);
  jobs.push(await start(projects[3]!.id));
  // After a restart they all count again, and none is dropped.
  await stopJobs();
  assert.deepEqual((await status()).jobs.unfinished, []);
  await recoverJobs();
  resumeJobs();
  assert.equal((await status()).jobs.unfinished.length, 50);
  await refused(start(projects[3]!.id), 'conflict', /The service already has 50/);
  await Promise.all(jobs.map(cancel));
  assert.deepEqual((await status()).jobs.unfinished, []);
}
console.log('headless service-status.verify: ok');
