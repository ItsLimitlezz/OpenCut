// render_frames with the real renderer: does a caller see what an export has at that frame, for
// every kind of clip, and is nothing left of a render that nobody waits for any more?
import { contextFor, createTestProject, OPERATOR_TOKEN, refused, TEST_ROOT, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureBrowser } from '@remotion/renderer';
import sharp from 'sharp';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from '../../src/editor/types.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { openArtifact } from './artifacts.ts';
import { API_PREFIX, OPERATOR, type JsonObject, type ResultImage } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { createHeadlessApi } from './http.ts';
import { OPERATIONS } from './registry.ts';

const temporary = join(TEST_ROOT, 'temporary');
mkdirSync(temporary);
process.env.TMPDIR = temporary; // Remotion writes there, and this looks what stays.

const { setUploadsDirProvider } = await import('../plugins/export-rendering.ts');
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
const { disposeServeBundle, getServeUrl } = await import('../../remotion/serve-bundle.mjs');
setUploadsDirProvider(uploadDir);

const dispatcher = createDispatcher(OPERATIONS);
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, contextFor(OPERATOR)) as Promise<Record<string, any>>;
const look = async (args: JsonObject) => (await call('render_frames', args)).images as readonly ResultImage[];

async function until(what: string, isTrue: () => boolean): Promise<void> {
  for (const end = Date.now() + 60_000; !isTrue(); await delay(20)) assert(Date.now() < end, `never happened: ${what}`);
}

// --- Media and projects -------------------------------------------------------------------

const ffmpeg = (...args: string[]) => execFileSync(ffmpegBin(), ['-v', 'error', ...args]);
const color = (name: string, size: string) => ['-f', 'lavfi', '-i', `color=${name}:s=${size}:r=30:d=1`];
const file = (name: string) => join(uploadDir(), name);
const src = (name: string) => `/media/uploads/${name}`;
mkdirSync(uploadDir(), { recursive: true });
ffmpeg(...color('red', '320x180'), ...color('lime', '320x180'), ...color('blue', '320x180'), '-f', 'lavfi', '-i', 'sine=frequency=440:d=3',
  '-filter_complex', '[0][1][2]concat=n=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file('three.mp4'));
ffmpeg(...color('red', '200x200'), ...color('blue', '200x200'), '-filter_complex', '[0][1]concat', '-r', '10', file('two.gif'));
ffmpeg(...color('yellow', '1000x500'), '-frames:v', '1', file('photo.png'));
writeFileSync(file('logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#00f"/></svg>');
writeWav(file('talk.wav'), 3);

const assets: MediaAsset[] = ([
  ['video', 'three.mp4', 90, 320, 180], ['gif', 'two.gif', 60, 200, 200], ['image', 'photo.png', 90, 1000, 500],
  ['svg', 'logo.svg', 90, 300, 300], ['audio', 'talk.wav', 90],
] as const).map(([kind, name, durationInFrames, width, height]) => ({ id: kind, name, kind, src: src(name), durationInFrames, width, height }));
const graphic = {
  kind: 'motion-graphic', width: 640, height: 360,
  code: 'const Color = ({ item }) => <AbsoluteFill style={{ background: useCurrentFrame() < 30 ? "red" : "blue" }} />;',
} as const;
assets.push({ ...graphic, id: 'graphic', name: 'Graphic', src: '', durationInFrames: 60 });

const clip = (id: string, kind: TimelineItem['kind'], startFrame: number, more: Partial<TimelineItem> = {}): TimelineItem => (
  { id, name: id, kind, track: 'track_v1', startFrame, durationInFrames: 30, ...more }
);
async function project(name: string, items: TimelineItem[], more: Partial<Timeline> = {}, others: Timeline[] = []): Promise<string> {
  const { id } = await createTestProject(name, 0);
  const key = `project:${id}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const timeline = { ...doc.timelines[0]!, fps: 30, width: 640, height: 360, items, ...more };
  await setStoredEntry(key, { ...doc, assets, timelines: [timeline, ...others.map((other) => ({ ...timeline, ...other }))] });
  return id;
}

// --- Reading images -----------------------------------------------------------------------

type Color = readonly number[];
/** Left, top, width and height as parts of the whole. */
const [WHOLE, MIDDLE, TOP] = [[0, 0, 1, 1], [0.4, 0.45, 0.2, 0.1], [0, 0, 1, 0.1]] as const;
async function colorOf(jpeg: Buffer, [x, y, w, h]: readonly [number, number, number, number] = WHOLE): Promise<Color> {
  const { width, height } = await sharp(jpeg).metadata();
  const part = { left: Math.round(x * width), top: Math.round(y * height), width: Math.round(w * width), height: Math.round(h * height) };
  const { channels } = await sharp(await sharp(jpeg).extract(part).toBuffer()).stats();
  return channels.map(({ mean }) => Math.round(mean));
}
const bytes = (image: ResultImage) => Buffer.from(image.data, 'base64');
const isNear = (actual: Color, expected: Color, by = 45) => actual.every((value, index) => Math.abs(value - expected[index]!) <= by);
const near = (actual: Color, expected: Color, what: string) => assert(isNear(actual, expected), `${what}: ${actual} instead of ${expected}`);
const [RED, LIME, BLUE, YELLOW, WHITE] = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 255, 255]] as const;

// The worker of an export runs under tsx, which keeps its cache here.
const left = () => String(readdirSync(temporary).filter((name) => !name.startsWith('tsx-')));

try {
  await getServeUrl(); // Builds the renderer, which takes a while and stays until the end.
  const nothingLeft = left();
  const uploads = readdirSync(uploadDir());
  const clean = () => left() === nothingLeft;

  // --- One timeline with everything, and the same frames of its export, made at the same time ---

  const picture = { width: 640, height: 360 };
  const many = await project('Many', [
    clip('video', 'video', 0, { ...picture, src: src('three.mp4'), srcInFrame: 30 }),
    clip('photo', 'image', 30, { ...picture, src: src('photo.png') }),
    clip('inverted', 'image', 60, { ...picture, src: src('photo.png'), effects: [{ id: 'fx', assetId: 'builtin:fx-invert' }] }),
    clip('solid', 'solid', 90, { props: { color: '#0000ff' } }),
    clip('title', 'text', 90, { track: 'track_v2', props: { text: '█████', color: '#ffffff', fontSize: 120 } }),
    clip('gif', 'gif', 120, { ...picture, src: src('two.gif') }),
    clip('svg', 'svg', 150, { ...picture, src: src('logo.svg') }),
    clip('graphic', 'motion-graphic', 180, { ...graphic, templateId: 'graphic', props: {} }),
    clip('nested', 'sequence', 210, { ...picture, timelineId: 'inner' }),
    clip('sound', 'audio', 0, { track: 'track_a1', src: src('talk.wav'), durationInFrames: 270 }),
  ], {
    trackOrder: ['track_v2', 'track_v1', 'track_a1'],
    tracks: { track_v2: { kind: 'video' }, track_v1: { kind: 'video' }, track_a1: { kind: 'audio' } },
    transitions: [{ id: 'mix', type: 'cross-dissolve', durationInFrames: 10, outgoingItemId: 'video', incomingItemId: 'photo', trackId: 'track_v1' }],
  }, [{ id: 'inner', name: 'Inner', items: [clip('in', 'solid', 0, { props: { color: '#ff0000' } })] } as Timeline]);

  const { job: { id: jobId } } = await call('start_export', { projectId: many, codec: 'h264' });
  let { job } = await call('get_job', { projectId: many, jobId });
  for (; job.status === 'queued' || job.phase === 'preparing'; ({ job } = await call('get_job', { projectId: many, jobId }))) await delay(50);
  const frames = [10, 30, 50, 75, 105, 130, 165, 195, 225, 250];
  const images = await look({ projectId: many, frames });
  assert.deepEqual(images.map(({ frame }) => frame), frames);
  while (['queued', 'running'].includes(job.status)) ({ job } = await call('get_job', { projectId: many, jobId, waitSeconds: 55 }));
  assert.deepEqual([job.status, job.processedFrames], ['completed', 270], JSON.stringify(job.error));

  const middle = await Promise.all(images.map((image) => colorOf(bytes(image), MIDDLE)));
  const named = [LIME, null, YELLOW, BLUE, WHITE, RED, BLUE, RED, RED] as const;
  named.forEach((expected, index) => expected && near(middle[index]!, expected, `frame ${frames[index]}`));
  assert(!isNear(middle[1]!, LIME, 60) && !isNear(middle[1]!, YELLOW, 60), `a transition mixes both clips: ${middle[1]}`);
  near(middle[9]!, [32, 32, 32], 'a gap');
  const { path } = await openArtifact(many, job.artifactId);
  const exported = join(TEST_ROOT, 'exported');
  mkdirSync(exported);
  ffmpeg('-i', path, '-vf', `select='${frames.map((frame) => `eq(n,${frame})`).join('+')}'`, '-fps_mode', 'passthrough', join(exported, '%02d.png'));
  for (const [index, image] of images.entries()) {
    if (image.frame === 130) continue; // An export plays a GIF by the clock, so any of its pictures can be there.
    const twin = await sharp(join(exported, `${String(index + 1).padStart(2, '0')}.png`)).png().toBuffer();
    for (const part of [WHOLE, MIDDLE, TOP]) {
      near(await colorOf(bytes(image), part), await colorOf(twin, part), `frame ${image.frame} beside its export`);
    }
  }

  // --- Assets alone ---------------------------------------------------------------------------

  const { revision, fps, durationInFrames, assetId, images: seen } = await call('render_frames', { projectId: many, assetId: 'video', seconds: [2.5, 0.5, 1.5] });
  assert.equal(revision, (await call('read_timeline', { projectId: many })).revision);
  assert.deepEqual([fps, durationInFrames, assetId], [30, 90, 'video']);
  assert.deepEqual(seen.map(({ frame }: ResultImage) => frame), [75, 15, 45], 'in the order that was asked for');
  for (const [index, expected] of [BLUE, RED, LIME].entries()) near(await colorOf(bytes(seen[index])), expected, `second ${index}`);
  for (const [id, colors, size] of [
    ['gif', [RED, RED, BLUE, BLUE], [200, 200]], ['image', [YELLOW], [640, 320]],
    ['svg', [BLUE], [300, 300]], ['graphic', [RED, RED, BLUE, BLUE], [640, 360]],
  ] as const) {
    const shown = await look({ projectId: many, assetId: id });
    assert.equal(shown.length, colors.length, id);
    for (const [index, image] of shown.entries()) near(await colorOf(bytes(image)), colors[index]!, `${id} ${image.frame}`);
    const { width, height, format } = await sharp(bytes(shown[0]!)).metadata();
    assert.deepEqual([width, height, format], [...size, 'jpeg'], id);
  }
  const [large] = await look({ projectId: many, assetId: 'image', longEdge: 1024 });
  assert.equal((await sharp(bytes(large!)).metadata()).width, 1000, 'never larger than the original');
  const [small] = await look({ projectId: many, frames: [0], longEdge: 160 });
  assert.equal((await sharp(bytes(small!)).metadata()).width, 160);

  // --- Captions, also where there is nothing but sound ----------------------------------------

  const words = [{ text: 'WWWWWW', start: 0, end: 900 }];
  const talk = clip('talk', 'audio', 0, { track: 'track_a1', src: src('talk.wav'), durationInFrames: 90, transcript: words });
  const spoken = await project('Spoken', [talk], { trackOrder: ['track_v1', 'track_a1'], tracks: { track_v1: { kind: 'video' }, track_a1: { kind: 'audio' } } });
  await refused(look({ projectId: spoken }), 'export_rejected', /only sound/);
  const edit = async (args: JsonObject) => {
    const { revision: expectedRevision } = await call('read_timeline', { projectId: spoken });
    await call('apply_edit', { projectId: spoken, expectedRevision, edits: [{ tool: 'edit_captions', args }] });
  };
  await edit({ action: 'enable', preset: 'bold-outline' });
  const brightest = async (image: ResultImage) => Math.max(...(await sharp(bytes(image)).stats()).channels.map(({ max }) => max));
  const [page] = (await call('inspect', { projectId: spoken, tool: 'read_captions' })).result.pages;
  // The last caption stays for one and a half seconds.
  const [word, silence] = await look({ projectId: spoken, seconds: [(page.start + page.end) / 2000, page.end / 1000 + 1.8] });
  assert(await brightest(word!) > 200 && await brightest(silence!) < 100, 'the caption shows while the word is spoken, and not after');

  // The container has no network, so the font has to come with the app, and one that does not is named.
  const chrome = await ensureBrowser() as { readonly path: string };
  const configured = process.env.CC_BROWSER_EXECUTABLE;
  process.env.CC_BROWSER_EXECUTABLE = join(TEST_ROOT, 'offline-chrome');
  writeFileSync(process.env.CC_BROWSER_EXECUTABLE,
    `#!/bin/sh\nexec '${chrome.path}' --host-resolver-rules='MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1' "$@"\n`, { mode: 0o700 });
  const spokenAt = { projectId: spoken, seconds: [(page.start + page.end) / 2000] };
  await edit({ action: 'style', json: '{"fontFamily":"Noto Serif SC"}' });
  await refused(look(spokenAt), 'export_rejected', /font "Noto Serif SC" could not be loaded .* such as "Noto Sans SC"/);
  await edit({ action: 'style', json: '{"fontFamily":"Noto Sans SC"}' });
  assert(await brightest((await look(spokenAt))[0]!) > 200, 'a caption without internet');
  if (configured === undefined) delete process.env.CC_BROWSER_EXECUTABLE;
  else process.env.CC_BROWSER_EXECUTABLE = configured;

  await edit({ action: 'disable' });
  await refused(look({ projectId: spoken }), 'export_rejected', /only sound/);

  // --- What cannot be drawn says why ----------------------------------------------------------

  const broken = await project('Broken', [clip('bad', 'motion-graphic', 0, { ...graphic, code: 'const Bad = ({ item }) => <b', templateId: 'bad', props: {} })]);
  await refused(look({ projectId: broken }), 'export_rejected', /bad — compile error: \S+/);
  const lost = await project('Lost', [clip('gone', 'video', 0, { src: src('gone.mp4') })]);
  const { details } = await refused(look({ projectId: lost }), 'export_rejected', /missing or cannot be read/);
  assert.deepEqual((details!.issues as Array<{ itemId: string }>).map(({ itemId }) => itemId), ['gone']);

  // --- A caller that hangs up ends the render, whose browser and files go -----------------------

  const browsers = () => execFileSync('ps', ['-eo', 'ppid=,args='], { encoding: 'utf8' })
    .split('\n').filter((line) => line.trim().startsWith(`${process.pid} `) && /chrom|remotion/i.test(line)).length;
  await until('the browsers of the finished renders are gone', () => browsers() === 0 && clean());
  const api = createHeadlessApi();
  await api.start();
  const server = createServer((req, res) => void api.handle(req, res)).listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${API_PREFIX}/render_frames`;
  const post = (signal?: AbortSignal) => fetch(url, {
    method: 'POST',
    signal,
    headers: { Authorization: `Bearer ${OPERATOR_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: many, frames: Array.from({ length: 12 }, (_, index) => index * 20) }),
  });
  const caller = new AbortController();
  const answer = post(caller.signal);
  await until('a browser draws', () => browsers() > 0 && !clean());
  caller.abort();
  await assert.rejects(answer, /abort/i);
  await until('the browser and its files are gone', () => browsers() === 0 && clean());

  // The same when the service stops, but then somebody still wants to know.
  const interrupted = post();
  await until('a browser draws again', () => browsers() > 0 && !clean());
  await api.close();
  const { status } = await interrupted;
  assert.equal(status, 503);
  await until('the browser and its files are gone again', () => browsers() === 0 && clean());
  server.close();
  server.closeAllConnections();
  assert.deepEqual(readdirSync(uploadDir()), uploads);
} finally {
  await disposeServeBundle();
}
if (!process.env.CC_REMOTION_BUNDLE) assert.equal(left(), '');
rmSync(temporary, { recursive: true });
console.log('headless frames-render.verify: ok');
