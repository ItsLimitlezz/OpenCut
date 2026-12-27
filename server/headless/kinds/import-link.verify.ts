// Imports from a link in real workers, with a program that stands in for yt-dlp and a local server that
// stands in for the internet: what is refused, what joins the project, and what a cancel or a crash leaves.
import { principal, refused, TEST_ROOT, writeWav } from '../test-library.ts';
import { narrated } from '../test-narration.ts';
import { PUBLIC_ADDRESS, readNotes, startInternet, writeProgram } from '../../link-import/test-support.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256File } from '../../../shared/node-content-hash.ts';
import { claimOfflineProjectOwnership, releaseProjectEditOwnership } from '../../external-agent/project-edit-ownership.ts';
import { uploadDir } from '../../media-dir.ts';
import type { JsonObject, Scope } from '../contract.ts';
import { attemptFolder, type Job, jobFolder, jobStore } from '../job-record.ts';
import { recoverJobs, resumeJobs, stopJobs } from '../jobs.ts';
import { addFile, recoverImports } from '../media-import.ts';
import { importLinkKind } from './import-link.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const notes = join(TEST_ROOT, 'notes');
process.env.OPENCHATCUT_YTDLP_PATH = writeProgram(join(TEST_ROOT, 'yt-dlp'), '2026.01.01', notes);
const sound = join(TEST_ROOT, 'sound.wav');
writeWav(sound, 2);
const wav = readFileSync(sound);

const site = `http://${PUBLIC_ADDRESS}`;
const video = (id: string, file: string, extra: object = {}) => ({
  id, title: `Lake / “${id}”`, duration: 2, extractor_key: 'Example',
  formats: [{ url: `${site}/${file}`, ext: 'wav', vcodec: 'none', acodec: 'aac', filesize: wav.length }], ...extra,
});
const pages: Record<string, object> = {
  '/lake': video('lake', 'sound.wav'),
  '/login': { error: '[example] 1: This video is only available for registered users. Use --cookies' },
  '/hangs': video('hangs', 'never.wav', { hangs: true }),
};
const internet = await startInternet((req, res) => {
  const path = req.url!;
  const isProgram = !req.headers['user-agent']?.startsWith('openchatcut');
  if (path === '/sound.wav') return res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length }).end(wav);
  if (path === '/never.wav') { res.writeHead(200); return res.write(wav.subarray(0, 500)); }
  if (path === '/away' && isProgram) return res.writeHead(302, { location: 'http://10.0.0.7/admin' }).end();
  if (!isProgram) return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
  return pages[path] ? res.writeHead(200).end(JSON.stringify(pages[path])) : res.writeHead(404).end();
});
process.env.PROXY_URL = internet.proxyUrl;
mkdirSync(uploadDir(), { recursive: true });
const library = () => readdirSync(uploadDir(), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map(({ name }) => name).sort();

type Project = Awaited<ReturnType<typeof narrated>>;
const call = (project: Project, args: JsonObject, scope: Scope = 'import') => project.call('import_assets', args, scope);
const start = async (project: Project, args: JsonObject) => (await call(project, args)).job as Job;
const read = async (project: Project, { id }: Pick<Job, 'id'>, waitSeconds = 0) => (await project.call('get_job', { jobId: id, waitSeconds }, 'read')).job as Job;
async function end(project: Project, job: Pick<Job, 'id'>): Promise<Job> {
  for (;;) {
    const current = await read(project, job, 55);
    if (!['queued', 'running'].includes(current.status)) return current;
  }
}
async function until(what: string, isTrue: () => boolean | Promise<boolean>): Promise<void> {
  for (const limit = Date.now() + 60_000; !await isTrue(); await delay(20)) assert(Date.now() < limit, `never happened: ${what}`);
}
const isAlive = (pid: number) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const pool = async (project: Project) => (await project.stored()).doc.assets;

// Refused before there is a job.
{
  const project = await narrated([], []);
  const { revision } = await project.stored();
  await refused(call(project, {}), 'invalid_request', /either paths or url/);
  await refused(call(project, { url: `${site}/lake`, paths: ['/tmp'] }), 'invalid_request', /either paths or url/);
  await refused(call(project, { paths: ['/tmp'] }), 'invalid_request', /expectedRevision is required/);
  await refused(call(project, { paths: ['/tmp'], expectedRevision: revision, quality: 'best' }), 'invalid_request', /belong to url/);
  for (const url of ['file:///etc/passwd', '--exec=id', '/etc/passwd', 'ftp://example.com/a.mp4']) await refused(call(project, { url }), 'invalid_request', /url/);
  await refused(call(project, { url: `${site}/lake`, quality: '4320p' }), 'invalid_request', /quality/);
  await refused(call(project, { url: `${site}/lake` }, 'edit'), 'forbidden', /"import"/);
  assert.deepEqual((await project.call('list_jobs', {}, 'read')).jobs, []);
}

// The video of a page joins the project, which is edited meanwhile. The same video again is not a second asset.
{
  const project = await narrated([], []);
  const requestId = randomUUID();
  const job = await start(project, { url: `${site}/lake`, requestId });
  assert.deepEqual([job.id, job.kind], [requestId, 'import_link']);
  await project.edit('manage_timelines', { action: 'create', name: 'Meanwhile' });
  assert.equal((await start(project, { url: `${site}/lake`, requestId })).id, requestId);
  const done = await end(project, job);
  assert.deepEqual([done.status, done.attempt], ['completed', 1], JSON.stringify(done.error));
  const [asset, ...others] = await pool(project);
  assert.deepEqual(others, []);
  const { id, name, sourceFilename, sourcePage, kind, sourceContentHash, src, durationInFrames } = asset!;
  assert.deepEqual({ name, sourceFilename, sourcePage, kind, sourceContentHash, durationInFrames }, {
    name: 'Lake / “lake”', sourceFilename: 'Lake - “lake”.wav', sourcePage: `${site}/lake`, kind: 'audio',
    sourceContentHash: await sha256File(sound), durationInFrames: 60,
  });
  assert.deepEqual(done.output, { assetId: id, name, kind, sourcePage });
  assert(existsSync(join(uploadDir(), src.slice('/media/uploads/'.length))));
  assert.equal((await project.stored()).doc.timelines.length, 2, 'the edit made meanwhile is kept');
  assert.equal((await project.call('list_assets', {}, 'read') as any).assets[0].sourcePage, `${site}/lake`);
  const { args, env } = readNotes(notes).find(({ args }) => args?.includes('--load-info-json'))!;
  assert(args.includes('--ignore-config'));
  assert.equal(env.OPENCHATCUT_MCP_TOKEN, undefined);
  assert.match(args[args.indexOf('-S') + 1]!, /1080/, 'the quality that needs no conversion');

  const before = library();
  const again = await end(project, await start(project, { url: `${site}/lake`, quality: 'best' }));
  assert.deepEqual(again.output, { ...done.output, duplicate: true });
  assert.deepEqual(library(), before);
  await until('its files are gone', () => !existsSync(jobFolder(again)));
}

// A link to a media file needs no yt-dlp.
{
  const project = await narrated([], []);
  const runs = readNotes(notes).length;
  const done = await end(project, await start(project, { url: `${site}/sound.wav` }));
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  const [asset] = await pool(project);
  assert.deepEqual([asset!.name, asset!.sourcePage, readNotes(notes).length], ['sound.wav', undefined, runs]);
}

// What went wrong is told in plain words, and nothing is left. The own network stays closed.
{
  const project = await narrated([], []);
  const before = library();
  for (const [path, code, message] of [
    ['/login', 'login', /needs a login/], ['/nothing', 'unavailable|unsupported|failed|outdated', /./], ['/away', 'blocked_address', /not on the public internet/],
  ] as const) {
    const { status, error } = await end(project, await start(project, { url: site + path }));
    assert.equal(status, 'failed');
    assert.match(error!.code, new RegExp(`^(?:${code})$`));
    assert.match(error!.message, message);
  }
  const { error } = await end(project, await start(project, { url: 'http://192.168.0.1/video.mp4' }));
  assert.equal(error!.code, 'blocked_address');
  assert(!internet.visited.some((visit) => visit.includes('admin') || visit.startsWith('192.')), 'nothing got to the own network');
  assert.deepEqual([await pool(project), library()], [[], before]);
  assert.equal(importLinkKind.failure({ message: 'x', code: 'disk_full' }).code, 'storage_full');
  assert.deepEqual([importLinkKind.failure({ message: 'x', code: 'outdated' }).retryable, importLinkKind.failure({ message: 'x', code: 'drm' }).retryable], [true, false]);
}

// Cancelled in the middle: the program and what it started end.
{
  const project = await narrated([], []);
  const known = readNotes(notes).length;
  const job = await start(project, { url: `${site}/hangs` });
  await until('it downloads', () => readNotes(notes).slice(known).some(({ child }) => child));
  const pids = readNotes(notes).slice(known).flatMap(({ pid, child, args }) => (child ? [child] : args.includes('--load-info-json') ? [pid] : []));
  assert.equal(pids.length, 2);
  assert(pids.every(isAlive));
  await until('there is progress', async () => (await read(project, job)).phase === 'downloading');
  await refused(project.call('cancel_job', { jobId: job.id }, 'export'), 'forbidden', /"import"/);
  // A key that may import and edit.
  const { cancelJob } = await import('../jobs.ts');
  assert.equal((await cancelJob(project.id, job.id, principal(['edit', 'import']))).status, 'cancelled');
  await until('both processes and the files are gone', () => !pids.some(isAlive) && !existsSync(jobFolder(job)));
  assert.deepEqual(await pool(project), []);
}

// Somebody else edits when the file is there. It waits, also through a restart of the service.
{
  const project = await narrated([], []);
  const before = library();
  const claimed = await claimOfflineProjectOwnership(project.id, 'somebody');
  assert(claimed.status === 'claimed');
  const job = await start(project, { url: `${site}/lake` });
  await until('the file is there', async () => existsSync(join(attemptFolder((await jobStore.read(project.id, job.id))!), 'result.json')));
  await until('the library has it', () => library().length > before.length);
  await delay(300);
  assert.equal((await read(project, job)).status, 'running');
  await stopJobs();
  assert.equal((await jobStore.read(project.id, job.id))!.status, 'queued');
  assert.deepEqual(library(), before, 'no file without a project');
  await recoverJobs();
  resumeJobs();
  await releaseProjectEditOwnership(claimed.claim);
  const done = await end(project, job);
  assert.deepEqual([done.status, done.attempt], ['completed', 1], JSON.stringify(done.error));
  assert.equal((await pool(project)).length, 1);
}

// The service is killed between the library and the project: the next one removes the file.
{
  const project = await narrated([], []);
  const before = library();
  const folder = join(TEST_ROOT, 'attempt');
  mkdirSync(folder);
  copyFileSync(sound, join(folder, 'media.wav'));
  await addFile({ projectId: project.id, path: join(folder, 'media.wav'), root: folder, sha256: await sha256File(sound) }, new AbortController().signal, async () => {
    assert(library().length > before.length);
    await recoverImports();
    assert.deepEqual(library(), before);
  });
}

internet.close();
assert.deepEqual(logged.filter((line) => !/^\[headless\] job \S+ failed/.test(line)), []);
console.log('headless import-link.verify: ok');
