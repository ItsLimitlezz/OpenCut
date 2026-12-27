// "Import from a link" through its route, with a program that stands in for yt-dlp and a server that stands
// in for the internet: what the program is told, the progress, the ways out, and what must not be reached.
import { TEST_ROOT, writeWav } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LinkEvent, LinkPreview, LinkProgress } from '../../shared/link-import.ts';
import { uploadDir } from '../media-dir.ts';
import { createImportUrlRoute } from '../plugins/import-url-route.ts';
import { choicesOf, formatArgs } from './formats.ts';
import { progressReader } from './page.ts';
import { problemOf } from './problem.ts';
import { readNotes, startInternet, writeProgram } from './test-support.ts';
import { updateTool } from './tool.ts';

const notes = join(TEST_ROOT, 'notes');
process.env.OPENCHATCUT_YTDLP_PATH = writeProgram(join(TEST_ROOT, 'yt-dlp'), '2026.01.01', notes);
process.env.OPENAI_API_KEY = 'sk-must-not-leave';
process.env.UPLOAD_MAX_BYTES = '3000000';
const uploads = uploadDir();
mkdirSync(uploads, { recursive: true });

const sound = join(TEST_ROOT, 'sound.wav');
writeWav(sound, 2);
const wav = readFileSync(sound);

// ---- The internet
const media = (id: string) => `http://cdn.example/${id}.wav`;
const video = (id: string, extra: object = {}) => ({
  id, title: `A\u202e title:\n“${id}” / 1`, duration: 2, extractor_key: 'Example',
  formats: [
    { url: media('silent'), ext: 'mp4', vcodec: 'avc1.4d', acodec: 'none', width: 1920, height: 1080, filesize: wav.length, protocol: 'http' },
    { url: media('sound'), ext: 'wav', vcodec: 'none', acodec: 'mp4a.40.2', filesize: wav.length, protocol: 'http' },
  ],
  ...extra,
});
const pages: Record<string, object> = {
  '/ok': video('ok'),
  '/login': { error: '[example] 1: Sign in to confirm your age. Use --cookies-from-browser' },
  '/live': video('live', { is_live: true }),
  '/list': { _type: 'playlist', title: 'Many', entries: [video('a'), video('b')] },
  '/around': { _type: 'playlist', title: 'Page', entries: [{ _type: 'url', url: 'http://video.example/ok' }] },
  '/skipped': video('skipped', { skipped: true }),
  '/hangs': video('hangs', { hangs: true, formats: [{ url: media('never'), ext: 'wav', vcodec: 'none', acodec: 'aac', filesize: 1000 }] }),
  '/endless': video('endless', { formats: [{ url: media('endless'), ext: 'wav', vcodec: 'none', acodec: 'aac' }] }),
  '/huge': video('huge', { formats: [{ url: media('sound'), ext: 'wav', vcodec: 'none', acodec: 'aac', filesize: 9e12 }] }),
  '/text': video('text', { formats: [{ url: 'http://cdn.example/playlist.mp4', ext: 'mp4', vcodec: 'avc1', acodec: 'aac' }] }),
};
const internet = await startInternet((req, res) => {
  const path = req.url!;
  const isProgram = !req.headers['user-agent']?.startsWith('openchatcut');
  if (path === '/sound.wav' || path === '/silent.wav') return res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length }).end(wav);
  if (path === '/never.wav') return res.writeHead(200).write(wav.subarray(0, 500));
  if (path === '/stalls.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': 2000 }).write(wav.subarray(0, 500));
    return setTimeout(() => res.write(wav.subarray(500, 1000)), 50);
  }
  if (path === '/endless.wav') {
    res.writeHead(200);
    const chunk = Buffer.alloc(1024 * 1024);
    const more = () => { while (!res.destroyed && res.write(chunk)); };
    res.on('drain', more);
    return more();
  }
  if (path === '/playlist.mp4') return res.writeHead(200).end('#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttp://127.0.0.1/secret.ts\n#EXT-X-ENDLIST\n');
  if (path === '/away') return isProgram ? res.writeHead(302, { location: 'http://router.internal-host/admin' }).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
  if (path === '/away-number') return isProgram ? res.writeHead(302, { location: `http://127.0.0.1:${internet.port}/ok` }).end() : res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
  if (path === '/gone.mp4') return res.writeHead(404).end();
  if (!pages[path]) return res.writeHead(404, { 'content-type': 'text/html' }).end();
  // To anybody else it is a page like any other.
  if (!isProgram) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html>');
  return res.writeHead(200).end(JSON.stringify(pages[path]));
});

// ---- The route, as the plugins mount it
const errors: string[] = [];
const route = createImportUrlRoute({ info() {}, warn() {}, error: (line: string) => errors.push(line) } as never, { ...internet, update: updateTool });
const server = createServer((req, res) => { req.url = req.url!.replace('/api/import-url', '') || '/'; void route(req, res); });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/import-url`;

const plain = async (path: string, body: object) => {
  const answer = await fetch(base + path, { method: 'POST', body: JSON.stringify(body) });
  return { status: answer.status, body: await answer.json() as any };
};
async function lines(path: string, body: object, signal?: AbortSignal, onLine?: (event: LinkEvent) => void) {
  const answer = await fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { accept: 'application/x-ndjson' }, signal });
  const events: any[] = [];
  let rest = '';
  for await (const text of answer.body!.pipeThrough(new TextDecoderStream())) {
    const parts = (rest + text).split('\n');
    rest = parts.pop()!;
    for (const part of parts) { events.push(JSON.parse(part)); onLine?.(events.at(-1)); }
  }
  assert.equal(rest, '', 'the last line is complete');
  return { progress: events.slice(0, -1).map((event) => event.progress as LinkProgress), end: events.at(-1) };
}
const leftOver = () => readdirSync(uploads).filter((name) => name.startsWith('.'));
const inLibrary = () => readdirSync(uploads).filter((name) => !name.startsWith('.'));
const lastRun = () => readNotes(notes).filter(({ args }) => args).at(-1)!;
const isAlive = (pid: number) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };

// ---- A link to a media file goes on as before, without yt-dlp
const direct = await plain('', { url: 'http://cdn.example/sound.wav' });
assert.equal(direct.status, 200);
assert.deepEqual(
  { ...direct.body, path: null, probe: null, contentHash: null },
  { ok: true, path: null, probe: null, contentHash: null, bytes: wav.length, contentType: 'audio/wav', filename: 'sound.wav', sourceUrl: 'http://cdn.example/sound.wav' },
);
assert.equal(readFileSync(join(uploads, direct.body.path.split('/').at(-1))).equals(wav), true);
assert.equal((await plain('', { url: 'http://cdn.example/gone.mp4' })).body.code, 'upstream_http');
assert.equal((await plain('', { url: 'http://router.internal-host/a.mp4' })).status, 400);
assert.equal((await plain('', { url: '' })).status, 400);
assert.deepEqual((await plain('/inspect', { url: 'http://cdn.example/sound.wav' })).body, { ok: true, preview: { kind: 'media', filename: 'sound.wav', bytes: wav.length } });
assert.equal(existsSync(notes), false, 'none of this needs yt-dlp');

// Progress is told four times a second. What comes in between is told as well when nothing follows it.
let told = 0;
const stalled = new AbortController();
const patience = setTimeout(() => stalled.abort(), 20_000);
await assert.rejects(lines('', { url: 'http://cdn.example/stalls.wav' }, stalled.signal, (event) => {
  if ('progress' in event) told = event.progress.bytes ?? 0;
  if (told === 1000) stalled.abort();
}), { name: 'AbortError' });
clearTimeout(patience);
assert.equal(told, 1000, 'the last bytes before the connection stalled');

// ---- What a page has, and the download of it
const { body: seen } = await plain('/inspect', { url: 'http://video.example/ok' });
assert.deepEqual(seen.preview satisfies LinkPreview, {
  kind: 'page', title: 'A title: “ok” / 1', site: 'Example', durationSeconds: 2,
  choices: [{ quality: 'best', height: 1080, bytes: wav.length * 2 }, { quality: '720p', height: 1080, bytes: wav.length * 2 }, { quality: 'audio', bytes: wav.length }],
});
const look = lastRun();
assert.deepEqual(look.args.slice(-2), ['--', 'http://video.example/ok'], 'an address can never be taken for an option');
for (const option of ['--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-remote-components']) assert(look.args.includes(option), option);
assert.match(look.args[look.args.indexOf('--js-runtimes') + 1]!, /^node:\//);
assert.match(look.args[look.args.indexOf('--proxy') + 1]!, /^http:\/\/127\.0\.0\.1:\d+$/);
assert.equal(JSON.stringify(look.env).includes('sk-must-not-leave'), false, 'no key of the app gets to the program');
assert.equal(look.env.HOME, look.cwd, 'nothing of the user is read');
assert(look.env.TMPDIR!.startsWith(join(uploads, '.link-')));

const before = inLibrary().length;
const visits = internet.visited.filter((place) => place === 'video.example/ok').length;
const { progress, end } = await lines('', { url: 'http://video.example/ok', quality: 'audio' });
assert.equal(end.ok, true, JSON.stringify(end));
assert.deepEqual([end.title, end.sourcePage, end.sourceUrl, end.filename], ['A title: “ok” / 1', 'http://video.example/ok', 'http://video.example/ok', 'A title- “ok” - 1.wav']);
assert.equal(readFileSync(join(uploads, end.path.split('/').at(-1))).equals(wav), true);
assert.equal(inLibrary().length, before + 1);
assert.deepEqual(progress.map(({ phase }) => phase).filter((phase, index, all) => phase !== all[index - 1]), ['download', 'finish']);
assert.equal(progress.every(({ ratio = 0 }, index, all) => ratio >= 0 && ratio <= 1 && (all[index].phase !== 'download' || ratio >= (all[index - 1]?.ratio ?? 0))), true);
// Only the first request of the server itself, to see whether it is a file: what yt-dlp found before was used again.
assert.equal(internet.visited.filter((place) => place === 'video.example/ok').length, visits + 1);
const download = lastRun().args;
assert.equal(download[download.indexOf('--max-filesize') + 1], '3000000');
assert(download.includes('--ffmpeg-location') && download.includes('native') && download.includes('-x'));
assert.deepEqual(leftOver(), []);

// A page around one video, and a choice that does not exist.
const around = await plain('', { url: 'http://video.example/around', quality: 'audio' });
assert.equal(around.body.ok, true, JSON.stringify([around, errors]));
assert.equal((await plain('', { url: 'http://video.example/ok', quality: '4k' })).status, 400);

// ---- Said in words that help
for (const [path, code] of [
  ['/login', 'login'], ['/live', 'live'], ['/list', 'playlist'], ['/missing', 'unavailable'], ['/skipped', 'too_large'],
  ['/huge', 'too_large'], ['/endless', 'too_large'], ['/text', 'not_media'], ['/away', 'blocked_address'], ['/away-number', 'blocked_address'],
] as const) {
  const { body } = await plain('', { url: `http://video.example${path}`, quality: path === '/text' ? 'best' : 'audio' });
  assert.deepEqual([path, body.ok, body.code], [path, false, code]);
  assert.equal(body.error.includes(TEST_ROOT), false);
  assert.deepEqual(leftOver(), [], path);
}
assert.equal(internet.visited.some((place) => /internal-host|127\.0\.0\.1/.test(place)), false, 'the own network was never asked');
assert.equal(inLibrary().length, before + 2);
for (const [text, code] of [
  ['[youtube] x: Private video. Sign in if you have been granted access', 'unavailable'], ['[youtube] x: Video unavailable. This video has been removed by the uploader', 'unavailable'],
  ['[youtube] x: The uploader has not made this video available in your country', 'region'], ['[youtube] x: Sign in to confirm you’re not a bot', 'robot_check'],
  ['[generic] Unsupported URL: x', 'unsupported'], ['[x] x: This video is DRM protected', 'drm'], ['[x] x: Unable to extract title; please report this issue', 'outdated'],
  ['unable to download video data: HTTP Error 403: Forbidden', 'outdated'], ['[x] x: Unable to download webpage: The read operation timed out', 'unreachable'], ['nobody knows', 'failed'],
] as const) assert.equal(problemOf(`WARNING: login needed\nERROR: ${text}`), code, text);

// ---- Hanging up ends everything that was started, and its files go
const stop = new AbortController();
const hanging = lines('', { url: 'http://video.example/hangs', quality: 'audio' }, stop.signal, (event) => {
  if ('progress' in event && event.progress.bytes) stop.abort();
});
await assert.rejects(hanging, { name: 'AbortError' });
const { pid } = lastRun();
const { child } = readNotes(notes).at(-1)!;
assert(child);
for (let wait = 0; wait < 100 && (isAlive(pid) || isAlive(child) || leftOver().length); wait += 1) await sleep(50);
assert.deepEqual([isAlive(pid), isAlive(child), leftOver()], [false, false, []]);

// ---- So does the end of the app, in the middle of a download
const lasting = join(TEST_ROOT, 'lasting');
writeFileSync(lasting, '#!/bin/sh\nsleep 600 &\necho $$ $!\nwait\n', { mode: 0o755 });
const app = join(TEST_ROOT, 'app.mts');
writeFileSync(app, `import { runTool } from ${JSON.stringify(new URL('./run.ts', import.meta.url).href)};
const onLine = (line) => { process.stdout.write(line, () => process.exit(0)); };
await runTool({ tool: ${JSON.stringify(lasting)}, args: [], workDir: ${JSON.stringify(join(TEST_ROOT, 'app'))}, signal: new AbortController().signal, onLine });`);
const pids = spawnSync(process.execPath, [...process.execArgv, app], { encoding: 'utf8' }).stdout.split(' ').map(Number);
assert.equal(pids.length, 2);
for (let wait = 0; wait < 100 && pids.some(isAlive); wait += 1) await sleep(50);
assert.deepEqual(pids.map(isAlive), [false, false]);

// ---- One bar for picture and sound
const bar: LinkProgress[] = [];
const read = progressReader((value) => bar.push(value));
read('OCC parts [900, 100]');
read('OCC file {"status":"downloading","filename":"a","downloaded_bytes":450,"total_bytes":900}');
read('OCC file {"status":"finished","filename":"a","downloaded_bytes":900}');
read('OCC file {"status":"downloading","filename":"b","downloaded_bytes":null,"fragment_index":1,"fragment_count":2}');
read('[download] OCC file {}');
read('OCC file not json');
assert.deepEqual(bar.map(({ ratio, bytes }) => [ratio, bytes]), [[0.45, 450], [0.9, 900], [0.95, 900]]);

// ---- What the editor can use as it is comes first, up to 1080p
const format = (height: number, vcodec: string, filesize: number, acodec = 'none') => ({ width: Math.round(height * 16 / 9), height, vcodec, acodec, filesize, protocol: 'https' });
assert.deepEqual(choicesOf([
  { vcodec: 'none', acodec: 'mp4a.40.2', filesize: 10 }, { vcodec: 'none', acodec: 'opus', filesize: 11 },
  format(720, 'avc1', 70), format(1080, 'avc1', 100), format(1080, 'vp9', 90), format(2160, 'vp9', 500), format(2160, 'av01', 400), { ...format(4320, 'avc1', 1), protocol: 'rtmp' },
]), [
  { quality: 'best', height: 2160, bytes: 410 }, { quality: '1080p', height: 1080, bytes: 110 }, { quality: '720p', height: 720, bytes: 80 }, { quality: 'audio', bytes: 10 },
]);
assert.deepEqual(choicesOf([]), [{ quality: 'best' }]);
assert.match(formatArgs('1080p').join(' '), /-S lang,res:1080,.*vcodec:h264,acodec:aac.* --merge-output-format mp4/);

internet.close();
server.close();
server.closeAllConnections();
rmSync(notes, { force: true });
console.log('link import verify: ok');
process.exit(0);
