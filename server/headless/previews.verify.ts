import { contextFor, createTestProject, refused, TEST_ROOT, webPrincipal } from './test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { uploadDir } from '../media-dir.ts';
import { probeMediaFile } from '../plugins/probe-media.ts';
import { accountsOf, grantsOf, listen, person, putVideo, useInProject } from '../web/media-test.ts';
import { createDispatcher } from './dispatch.ts';
import { editorMediaOperations } from './operations/editor-media.ts';
import { lightCopy, lightCopyFile, type LightProfile, startPreviews, stopPreviews } from './previews.ts';

const GIB = 1024 ** 3;
let freeBytes = 100 * GIB;
fs.statfs = (async () => ({ bavail: freeBytes, bsize: 1 })) as unknown as typeof fs.statfs;
syncBuiltinESMExports();
console.error = () => undefined;

const { id: projectId } = await createTestProject();
const dispatcher = createDispatcher(editorMediaOperations);
const prepare = (names: string[], profile: LightProfile) => (
  dispatcher.dispatch('prepare_previews', { projectId, names, profile }, contextFor(webPrincipal(['read'], projectId))) as unknown as Promise<{ ready: string[]; preparing: string[] }>);
const previews = () => (existsSync(join(uploadDir(), '.preview')) ? readdirSync(join(uploadDir(), '.preview')).sort() : []);
const unfinished = () => previews().filter((name) => name.includes('.tmp.'));

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; !await check(); tries += 1) {
    assert(tries < 600, `${what} did not happen`);
    await delay(100);
  }
}
async function sizeOf(name: string, profile: LightProfile): Promise<string> {
  await until(async () => await lightCopyFile(name, profile) !== null, `${profile} copy of ${name}`);
  const { streams } = await probeMediaFile((await lightCopyFile(name, profile))!) as { streams: Array<{ width?: number; height?: number; codec_type: string }> };
  assert(streams.some(({ codec_type }) => codec_type === 'audio'));
  return streams.filter(({ width }) => width).map(({ width, height }) => `${width}x${height}`).join();
}

const [WIDE, TALL, SMALL, HEAVY, CLEAR, SOUND, BROKEN, PICTURE] = [
  'wide.mp4', 'tall.mp4', 'small.mp4', 'heavy.mp4', 'clear.webm', 'sound.mp4', 'broken.mp4', 'picture.png',
];
putVideo(WIDE, { size: '2560x1440' });
putVideo(TALL, { size: '1440x2560' });
putVideo(SMALL);
putVideo(HEAVY, { size: '640x360', options: ['-qp', '0'] });
putVideo(CLEAR, { size: '2000x1200', seconds: 0.2, options: ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-pix_fmt', 'yuva420p', '-c:a', 'libopus'] });
putVideo(SOUND, { options: ['-vn'] });
for (const name of [BROKEN, PICTURE]) writeFileSync(join(uploadDir(), name), 'nothing');
const everything = [WIDE, TALL, SMALL, HEAVY, CLEAR, SOUND, BROKEN, PICTURE];
await useInProject(projectId, everything.map((name) => ({ kind: 'video', src: `/media/uploads/${name}` })));

// Whatever is too large or too heavy gets a copy that fits the profile, whichever way it is turned.
{
  const asked = await prepare(everything, '720p');
  assert.deepEqual(asked, { ready: [], preparing: [WIDE, TALL, HEAVY] });
  assert.equal(await sizeOf(WIDE, '720p'), '1280x720');
  assert.equal(await sizeOf(TALL, '720p'), '720x1280');
  assert.equal(await sizeOf(HEAVY, '720p'), '640x360');
  assert.deepEqual(await prepare(everything, '720p'), { ready: [WIDE, TALL, HEAVY], preparing: [] });
  assert.deepEqual((await prepare([WIDE, WIDE, SMALL], '1080p')).preparing, [WIDE]);
  assert.equal(await sizeOf(WIDE, '1080p'), '1920x1080');
  await refused(prepare([WIDE, 'of-another-project.mp4'], '720p'), 'not_found');
}

// It is made without the window that asked for it, and the browser gets it in parts.
{
  const member = person('member');
  const web = await listen(accountsOf(grantsOf([[member, projectId, 'viewer']])), [member]);
  putVideo(WIDE, { size: '2560x1440', seconds: 2 });
  assert.equal(await lightCopyFile(WIDE, '720p'), null, 'a copy of the earlier file is not one of this file');
  const path = `/api/preview-proxy?src=${encodeURIComponent(`/media/uploads/${WIDE}`)}&profile=720p`;
  const leaving = request({ host: '127.0.0.1', port: web.port, path, headers: { 'x-test-user': member.id }, agent: false }).on('error', () => undefined);
  leaving.end();
  await once(leaving, 'response');
  leaving.destroy();
  assert.deepEqual((await web.ask(member, 'GET', path)).json().proxy, { status: 'preparing', reason: 'in-progress' });
  assert.equal((await web.ask(member, 'GET', path.replace('preview-proxy', 'preview-proxy-file'))).status, 404);
  assert.equal(await sizeOf(WIDE, '720p'), '1280x720');

  const { proxy } = (await web.ask(member, 'GET', path)).json();
  assert.equal(proxy.status, 'ready');
  const whole = await web.ask(member, 'GET', proxy.previewSrc);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['content-type'], 'video/mp4');
  const part = await web.ask(member, 'GET', proxy.previewSrc, { headers: { range: 'bytes=100-199' } });
  assert.deepEqual([part.status, part.bytes], [206, whole.bytes.subarray(100, 200)]);
  assert.equal((await web.ask(member, 'GET', proxy.previewSrc, { headers: { 'if-none-match': whole.headers.etag! } })).status, 304);
  assert.equal((await web.ask(member, 'GET', `${path}0`)).status, 400);
  web.close();
}

// What cannot be made is not tried again and again, unless somebody asks for exactly that.
{
  assert.equal((await lightCopy(SOUND, '720p', true)).status, 'preparing');
  await until(async () => (await lightCopy(SOUND, '720p')).status === 'failed', 'the failure');
  const failed = await lightCopy(SOUND, '720p');
  assert(failed.status === 'failed' && !failed.error.includes(TEST_ROOT));
  assert.deepEqual(await prepare([SOUND], '720p'), { ready: [], preparing: [] });
  assert.equal((await lightCopy(SOUND, '720p', true)).status, 'preparing');
  await until(async () => (await lightCopy(SOUND, '720p')).status === 'failed', 'the second failure');
  // A video that did not play in the browser gets a copy although it looked fine.
  assert.equal((await lightCopy(SMALL, '720p', true)).status, 'preparing');
  assert.equal(await sizeOf(SMALL, '720p'), '320x180');
  assert.equal((await lightCopy(SMALL, '720p')).status, 'ready');
}

// Without room for it nothing is started, and nothing is remembered.
{
  freeBytes = GIB;
  const full = await lightCopy(TALL, '1080p');
  assert(full.status === 'failed' && /disk space/.test(full.error));
  freeBytes = 100 * GIB;
  assert.equal((await lightCopy(TALL, '1080p')).status, 'preparing');
}

// Stopping the service ends the work at once and leaves nothing behind. What a killed one left goes at the next start.
{
  putVideo(WIDE, { size: '2560x1440', seconds: 20 });
  await lightCopy(WIDE, '1080p');
  await until(() => unfinished().some((name) => name.startsWith(WIDE)), 'the start');
  await stopPreviews();
  assert.deepEqual(unfinished(), []);
  assert.equal(await lightCopyFile(WIDE, '1080p'), null);

  const [old, recent] = ['old.720p.proxy.mp4.1.tmp.mp4', 'recent.720p.proxy.mp4.2.tmp.mp4'];
  for (const name of [old, recent]) writeFileSync(join(uploadDir(), '.preview', name!), 'half');
  utimesSync(join(uploadDir(), '.preview', old!), 1000, 1000);
  const finished = previews().filter((name) => !name.includes('.tmp.'));
  await startPreviews();
  assert.deepEqual(unfinished(), [recent]);
  assert.deepEqual(previews().filter((name) => !name.includes('.tmp.')), finished);
}

console.log('previews.verify: ok');
