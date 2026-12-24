import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { appendFileSync, readdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stopPreviews } from '../headless/previews.ts';
import { uploadDir } from '../media-dir.ts';
import { mediaRoutes } from './media-routes.ts';
import { accountsOf, grantsOf, listen, person, putVideo, useInProject } from './media-test.ts';

const MIB = 1024 ** 2;

/** What each read of a file took from the disk. */
const reads: Array<{ readonly bytes: () => number }> = [];
const { createReadStream } = fs;
fs.createReadStream = ((path: string, options: object) => {
  const stream = createReadStream(path, options);
  reads.push({ bytes: () => stream.bytesRead });
  return stream;
}) as typeof createReadStream;
syncBuiltinESMExports();
console.error = () => undefined;

const [alice, bob, viewer, root] = [person('alice'), person('bob'), person('viewer'), person('root', true)];
const mine = await createTestProject('Mine');
const theirs = await createTestProject('Theirs');
const grants = grantsOf([
  [alice, mine.id, 'editor'],
  [bob, theirs.id, 'editor'],
  [viewer, mine.id, 'viewer'],
]);
const OWN = '10000000-0000-4000-8000-000000000001.mp4';
const SECRET = '20000000-0000-4000-8000-000000000002.mp4';
const ABSENT = '30000000-0000-4000-8000-000000000003.mp4';
const ownPath = putVideo(OWN);
putVideo(SECRET, { size: '200x200' });
await useInProject(mine.id, [{ kind: 'video', src: `/media/uploads/${OWN}` }]);
await useInProject(theirs.id, [{ kind: 'video', src: `/media/uploads/${SECRET}` }]);
const web = await listen(accountsOf(grants), [alice, bob, viewer, root]);
const address = (name: string) => `/media/uploads/${name}`;
const src = (name: string) => encodeURIComponent(address(name));
const listing = () => readdirSync(uploadDir(), { recursive: true }).map(String).sort();

// The routes, each with a request for one file.
type Ask = (name: string) => readonly [method: string, path: string, body?: object];
const READING: Record<string, Ask> = {
  original: (name) => ['GET', address(name)],
  'original, HEAD': (name) => ['HEAD', address(name)],
  waveform: (name) => ['GET', `/api/waveform?src=${src(name)}`],
  filmstrip: (name) => ['GET', `/api/filmstrip?src=${src(name)}`],
  frame: (name) => ['GET', `/api/media-frame?src=${src(name)}&time=0.2`],
  poster: (name) => ['GET', `/api/media-poster?src=${src(name)}`],
  proxy: (name) => ['GET', `/api/preview-proxy?src=${src(name)}&profile=720p`],
  'forced proxy': (name) => ['GET', `/api/preview-proxy?src=${src(name)}&force=1`],
  'proxy file': (name) => ['GET', `/api/preview-proxy-file?src=${src(name)}&profile=720p`],
  probe: (name) => ['POST', '/api/probe-media', { source: address(name) }],
};
const MAKING: Record<string, Ask> = {
  audio: (name) => ['POST', '/api/extract-audio', { src: address(name) }],
  normalise: (name) => ['POST', '/api/normalize-media', { src: address(name), forceCfr: true }],
  'normalise, preview': (name) => ['POST', '/api/normalize-media', { src: address(name), forceCfr: true, preview: true }],
  'normalise by force': (name) => ['POST', '/api/normalize-media', { src: address(name), force: true }],
};
const ask = (user: typeof alice, [method, path, body]: ReturnType<Ask>, headers = {}) => web.ask(user, method, path, { body, headers });

// Nobody gets anything of a file that none of their projects has, nor hears whether it exists, and
// nothing is made of it.
{
  const before = listing();
  const bytes = readFileSync(join(uploadDir(), SECRET));
  for (const [route, of] of Object.entries({ ...READING, ...MAKING })) {
    for (const headers of [{}, { range: 'bytes=0-9' }, { 'if-none-match': '*' }]) {
      const [secret, absent] = await Promise.all([ask(alice, of(SECRET), headers), ask(alice, of(ABSENT), headers)]);
      assert.equal(secret.status, 404, route);
      assert.deepEqual(secret.bytes, absent.bytes, route);
      assert.equal(secret.headers['content-length'], absent.headers['content-length'], route);
      assert.equal(secret.headers.etag, undefined, route);
    }
  }
  assert.deepEqual(listing(), before);
  assert.equal(reads.length, 0);
  assert.deepEqual(readFileSync(join(uploadDir(), SECRET)), bytes);

  // Not in another spelling either.
  for (const path of [
    `/media/uploads/%32${SECRET.slice(1)}`, `/media/uploads/../uploads/${SECRET}`, `/media/uploads/x%2F..%2F${SECRET}`, `/media/uploads//${SECRET}`,
    `/api/media-poster?src=${src(OWN)}&src=${src(SECRET)}`.replace(src(OWN), src(SECRET)), `/api/media-poster?src=${address(SECRET)}%3Fx`,
  ]) assert((await web.ask(alice, 'GET', path)).status >= 400, path);
  // What was checked is what is read, when a parameter comes twice.
  const twice = await web.ask(alice, 'GET', `/api/media-poster?src=${src(OWN)}&src=${src(SECRET)}`);
  assert.deepEqual(twice.bytes, (await ask(alice, READING.poster!(OWN))).bytes);
  assert.notDeepEqual(twice.bytes, (await ask(bob, READING.poster!(SECRET))).bytes);
}

// Whoever has the project gets all of it. A viewer does not add files to the library.
{
  for (const user of [alice, viewer, root]) {
    for (const [route, of] of Object.entries(READING).filter(([name]) => name !== 'proxy file' && name !== 'forced proxy')) {
      const answer = await ask(user, of(OWN));
      assert.equal(answer.status, 200, `${user.login} ${route} ${answer.bytes}`);
      assert(!answer.bytes.includes(TEST_ROOT), route);
    }
  }
  assert.deepEqual((await ask(alice, READING.proxy!(OWN))).json(), { proxy: { status: 'not-needed', reason: 'source-compatible' } });
  assert.equal((await ask(alice, READING.probe!(OWN))).json().probe.format.filename, address(OWN));
  const before = listing();
  for (const of of Object.values(MAKING)) assert.equal((await ask(viewer, of(OWN))).status, 404);
  assert.deepEqual(listing(), before);
}

// What is made of a file has a name of its own, leaves the file as it is, and belongs to the same project.
{
  const bytes = readFileSync(ownPath);
  const paths = [];
  for (const route of ['audio', 'normalise by force']) {
    const answer = await ask(alice, MAKING[route]!(OWN));
    assert.equal(answer.status, 200, answer.bytes.toString());
    const { path } = answer.json();
    assert.match(path, /^\/media\/uploads\/web-[0-9a-f]{32}\./);
    assert.equal((await web.ask(viewer, 'HEAD', path)).status, 200);
    assert.equal((await web.ask(bob, 'HEAD', path)).status, 404);
    assert.equal((await ask(alice, MAKING[route]!(OWN))).json().path, path);
    paths.push(path);
  }
  assert.deepEqual(readFileSync(ownPath), bytes);
  // Another version of the file under the same name gives another result.
  utimesSync(ownPath, 1000, 1000);
  assert(!paths.includes((await ask(alice, MAKING.audio!(OWN))).json().path));
}

// Only an administrator probes something that is not an upload.
{
  for (const source of ['/luts/a.cube', 'https://example.test/a.mp4', '/etc/passwd', '', '../secret']) {
    assert.equal((await web.ask(alice, 'POST', '/api/probe-media', { body: { source } })).status, 404, source);
  }
  assert.equal((await web.ask(root, 'POST', '/api/probe-media', { body: { source: '/etc/passwd' } })).status, 400);
}

// ffmpeg would open the files that such a text lists. As a video it could never be stored, but an SVG is text.
{
  const name = '40000000-0000-4000-8000-000000000004.svg';
  writeFileSync(join(uploadDir(), name), `ffconcat version 1.0\nfile ${SECRET}\n`);
  await useInProject(mine.id, [{ kind: 'video', src: address(OWN) }, { kind: 'svg', src: address(name) }]);
  assert.equal((await ask(alice, READING.original!(name))).status, 200);
  for (const [route, of] of Object.entries({ ...READING, ...MAKING }).filter(([key]) => !/original|proxy file/.test(key))) {
    assert.equal((await ask(alice, of(name))).status, 415, route);
  }
}

// A changed file reaches the browser at its next request, an unchanged one is not sent again.
{
  for (const route of ['original', 'waveform', 'filmstrip', 'frame', 'poster']) {
    const of = READING[route]!(OWN);
    const first = await ask(alice, of);
    const { etag, 'cache-control': caching } = first.headers;
    assert.equal(caching, 'private, no-cache', route);
    for (const known of [etag!, `W/${etag}`, `"other", ${etag}`]) {
      const again = await ask(alice, of, { 'if-none-match': known });
      assert.equal(again.status, 304, route);
      assert.equal(again.bytes.length, 0);
    }
    // One of another project hears nothing, also with the right version in hand.
    assert.equal((await ask(bob, of, { 'if-none-match': etag! })).status, 404);

    putVideo(OWN, { size: '160x90', seconds: 1.5 });
    const changed = await ask(alice, of, { 'if-none-match': etag! });
    assert.equal(changed.status, 200, route);
    assert.notDeepEqual(changed.bytes, first.bytes, route);
    if (route === 'original') {
      const part = await ask(alice, of, { range: 'bytes=0-9', 'if-range': etag! });
      assert.deepEqual([part.status, part.bytes.length], [200, changed.bytes.length], 'the rest of an old file is not completed from the new one');
      assert.equal((await ask(alice, of, { range: 'bytes=0-9', 'if-range': changed.headers.etag! })).status, 206);
    }
    putVideo(OWN);
  }
  // An error is not kept, and does not say where files lie.
  const broken = '50000000-0000-4000-8000-000000000005.mp4';
  writeFileSync(join(uploadDir(), broken), 'no video');
  await useInProject(mine.id, [OWN, broken].map((name) => ({ kind: 'video', src: address(name) })));
  for (const route of ['waveform', 'filmstrip', 'frame', 'poster', 'probe', 'audio', 'normalise']) {
    const answer = await ask(alice, { ...READING, ...MAKING }[route]!(broken));
    assert(answer.status >= 400, route);
    assert.equal(answer.headers.etag, undefined, route);
    assert(!answer.bytes.includes(TEST_ROOT) && answer.json().error, `${route}: ${answer.bytes}`);
  }
}

// A seek near the end of a large file reads that part only, also when the browser leaves in the middle.
{
  const large = '60000000-0000-4000-8000-000000000006.mp4';
  const path = join(uploadDir(), large);
  writeFileSync(path, '');
  truncateSync(path, 3000 * MIB);
  appendFileSync(path, Buffer.alloc(MIB, 7));
  const { size } = statSync(path);
  await useInProject(mine.id, [OWN, large].map((name) => ({ kind: 'video', src: address(name) })));
  reads.splice(0);
  const part = await ask(alice, READING.original!(large), { range: `bytes=${size - 1000}-${size - 501}` });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes ${size - 1000}-${size - 501}/${size}`);
  assert.deepEqual(part.bytes, Buffer.alloc(500, 7));
  assert.deepEqual(reads.map((read) => read.bytes()), [500]);
  assert.equal((await ask(alice, READING.original!(large), { range: `bytes=${size}-` })).status, 416);
  assert.equal((await ask(alice, READING['original, HEAD']!(large))).headers['content-length'], String(size));
  assert.equal(reads.length, 1);

  // What a player does: it asks for everything from here on, and leaves after the first bytes.
  const sending = request({ host: '127.0.0.1', port: web.port, path: address(large), headers: { 'x-test-user': alice.id, range: 'bytes=1000-' }, agent: false });
  sending.end();
  const [res] = await once(sending, 'response');
  await once(res, 'data');
  sending.destroy();
  await delay(300);
  assert.equal(reads.length, 2);
  assert(reads[1]!.bytes() < 64 * MIB, `${reads[1]!.bytes()} bytes read for a browser that left`);
}

// Losing the project ends all of it, and what is in no table entry has no route.
{
  grants.get(alice.id)!.clear();
  for (const of of Object.values({ ...READING, ...MAKING })) assert.equal((await ask(alice, of(OWN))).status, 404);
  for (const [method, path] of [['POST', '/upload'], ['DELETE', `/upload?name=${OWN}`], ['GET', '/upload/list'], ['PUT', address(OWN)], ['DELETE', address(OWN)], ['GET', '/media/uploads/'], ['GET', '/api/waveform/x']]) {
    assert(!mediaRoutes.some((policy) => policy.methods.includes(method!) && policy.path.test(path!.split('?')[0]!)), path);
  }
}

web.close();
await stopPreviews();
console.log('media-routes.verify: ok');
