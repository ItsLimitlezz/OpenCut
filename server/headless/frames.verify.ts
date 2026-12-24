// render_frames around the renderer: what it refuses, whose turn it is, and that a render ends
// when nobody waits for it. frames-render.verify.ts looks at the pictures.
import { contextFor, createTestProject, MEDIA_ROOT, principal, refused, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { MediaAsset, ProjectDoc, Timeline, TimelineItem } from '../../src/editor/types.ts';
import { uploadDir } from '../media-dir.ts';
import { registerMediaReference } from '../media-references.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import type { JsonObject, Principal } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { replaceStillRenderer, startFrames, stopFrames } from './frames.ts';
import { OPERATIONS } from './registry.ts';

type Input = Parameters<Parameters<typeof replaceStillRenderer>[0]>[0];
interface Render extends Input { finish(): void; fail(error: Error): void }

/** Every render that began, in order. Each ends when the test says so, or when it is cancelled. */
const renders: Render[] = [];
/** Renders end by themselves, unless a test turns this off. */
let instant = true;
replaceStillRenderer((input) => new Promise((resolve, reject) => {
  const finish = () => resolve(input.frames.map((frame) => ({ frame, base64: `picture ${frame}` })));
  renders.push({ ...input, finish, fail: reject });
  input.signal.addEventListener('abort', () => reject(new Error('Target closed.')), { once: true });
  if (instant) finish();
}));

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

const dispatcher = createDispatcher(OPERATIONS);
const reader = principal(['read']);
const other: Principal = { ...reader, id: '00000000-0000-4000-8000-000000000002' };
const look = (args: JsonObject, caller = reader, signal?: AbortSignal) => (
  dispatcher.dispatch('render_frames', args, contextFor(caller, signal)) as Promise<Record<string, any>>
);
async function until(isTrue: () => boolean): Promise<void> {
  for (let tries = 0; !isTrue(); tries += 1) {
    assert(tries < 100_000, 'it never happened');
    await tick();
  }
}
/** Loading the project takes a moment, and only then does a call get its place. */
async function inQueue(): Promise<void> {
  for (let index = 0; index < 200; index += 1) await tick();
}

const { id: projectId, revision } = await createTestProject(); // Two titles of 30 frames at 30 fps.
const key = `project:${projectId}`;

// The frames that are asked for, in that order, and what they are frames of.
{
  const answer = await look({ projectId, expectedRevision: revision, frames: [40, 3] });
  const { timelineId, ...rest } = answer;
  assert.deepEqual(rest, {
    projectId, revision, fps: 30, durationInFrames: 60,
    images: [{ frame: 40, mediaType: 'image/jpeg', data: 'picture 40' }, { frame: 3, mediaType: 'image/jpeg', data: 'picture 3' }],
  });
  assert.equal(timelineId, ((await getStoredEntry(key)).value as ProjectDoc).activeTimelineId);
  const framesOf = async (args: JsonObject) => (await look({ projectId, ...args })).images.map(({ frame }: JsonObject) => frame);
  assert.deepEqual(await framesOf({ seconds: [1.5, 0, 0.01] }), [45, 0], 'the nearest frame, once');
  assert.deepEqual(await framesOf({ seconds: [1.99] }), [59], 'still inside, so not frame 60');
  assert.deepEqual(await framesOf({}), [8, 23, 38, 53]);
  assert.equal(renders.at(-1)!.longEdge, 640);
  await look({ projectId, longEdge: 200 });
  assert.equal(renders.at(-1)!.longEdge, 200);
}

// What cannot be answered is refused before anything is drawn.
{
  const drawn = renders.length;
  await refused(look({ projectId, frames: [59, 60] }), 'invalid_request', /Frame 60 is past the end: this timeline has the frames 0 to 59, at 30 per second/);
  for (const time of [2, 1e300]) await refused(look({ projectId, seconds: [time] }), 'invalid_request', /past the end/);
  await refused(look({ projectId, frames: [1], seconds: [1] }), 'invalid_request', /not both/);
  await refused(look({ projectId, timelineId: 'a', assetId: 'b' }), 'invalid_request', /not both/);
  await refused(look({ projectId, frames: Array.from({ length: 13 }, (_, index) => index) }), 'invalid_request', /12/);
  await refused(look({ projectId, longEdge: 1025 }), 'invalid_request', /1024/);
  await refused(look({ projectId, timelineId: 'gone' }), 'not_found', /No timeline gone/);
  await refused(look({ projectId, assetId: 'gone' }), 'not_found', /No asset gone/);
  await refused(look({ projectId, expectedRevision: 'old' }), 'stale_revision');
  await refused(look({ projectId }, principal(['edit', 'export'])), 'forbidden');
  await refused(look({ projectId }, principal(['read'], 'elsewhere')), 'forbidden');
  const { id: empty } = await createTestProject('Empty', 0);
  await refused(look({ projectId: empty }), 'export_rejected', /empty/);
  assert.equal(renders.length, drawn);
}

// A timeline with nothing to see, and assets, among them media that stays outside the library.
const { id: media } = await createTestProject('Media', 0);
{
  mkdirSync(uploadDir(), { recursive: true });
  const outside = join(MEDIA_ROOT, 'outside.wav');
  writeWav(outside);
  await registerMediaReference(uploadDir(), 'outside.mp4', outside);
  const doc = (await getStoredEntry(`project:${media}`)).value as ProjectDoc;
  const clip = (id: string, kind: TimelineItem['kind'], track: string): TimelineItem => (
    { id, name: id, kind, track, startFrame: 0, durationInFrames: 30, src: '/media/uploads/outside.mp4' }
  );
  const asset = (id: string, kind: MediaAsset['kind']): MediaAsset => (
    { id, name: id, kind, src: '/media/uploads/outside.mp4', durationInFrames: 120, width: 100, height: 50 }
  );
  const timeline: Timeline = {
    ...doc.timelines[0]!, width: 320, height: 180, trackOrder: ['V1', 'A1'], tracks: { V1: { kind: 'video', hidden: true }, A1: { kind: 'audio' } },
    watermark: { enabled: false, text: 'mine' } as Timeline['watermark'],
  };
  await setStoredEntry(`project:${media}`, {
    ...doc,
    assets: [asset('film', 'video'), asset('photo', 'image'), asset('song', 'audio'), asset('letter', 'document')],
    activeTimelineId: 'hidden',
    timelines: [
      { ...timeline, id: 'hidden', items: [clip('picture', 'video', 'V1'), clip('sound', 'audio', 'A1')] },
      { ...timeline, id: 'marked', items: [clip('sound', 'audio', 'A1')], watermark: { enabled: true, text: 'mine' } as Timeline['watermark'] },
    ],
  });
  await refused(look({ projectId: media }), 'export_rejected', /only sound, or its picture tracks are hidden/);
  assert.equal((await look({ projectId: media, timelineId: 'marked' })).images.length, 4, 'a watermark can be seen');
  for (const kind of ['song', 'letter']) await refused(look({ projectId: media, assetId: kind }), 'export_rejected', /no picture/);
  assert.equal((await look({ projectId: media, assetId: 'photo' })).images.length, 1);

  instant = false;
  const links = join(uploadDir(), 'export-references');
  for (const end of ['finish', 'fail', 'full', 'leave'] as const) {
    const caller = new AbortController();
    const drawn = renders.length;
    const film = look({ projectId: media, assetId: 'film', frames: [119] }, reader, caller.signal);
    await until(() => renders.length > drawn);
    const render = renders.at(-1)!;
    assert.deepEqual([render.longEdge, render.state.width, render.state.height], [100, 100, 50], 'not larger than the original');
    assert.equal(render.state.items.length, 1);
    assert.equal(render.state.tracks, undefined, 'the hidden track is not the business of the asset');
    assert.equal(readdirSync(links).length, 1, 'the way for the renderer to the file');
    if (end === 'finish') {
      render.finish();
      await film;
    } else if (end === 'fail') {
      render.fail(new Error(`cannot decode ${uploadDir()}/outside.mp4`));
      const { message } = await refused(film, 'export_rejected', /cannot decode/);
      assert(!message.includes(uploadDir()), 'no host path in the answer');
      assert(logged.some((line) => line.includes(`cannot decode ${uploadDir()}`)), 'the log has the rest');
    } else if (end === 'full') {
      render.fail(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
      await refused(film, 'storage_full');
    } else {
      caller.abort();
      await refused(film, 'unavailable', /cancelled/);
    }
    assert.deepEqual(readdirSync(links), [], `nothing stays after ${end}`);
  }
}

// One at a time, first come, first served, and no key can fill the queue.
{
  const began = renders.length;
  const [first, second] = [new AbortController(), new AbortController()];
  const calls: Array<ReturnType<typeof look>> = [];
  for (let frame = 0; frame < 8; frame += 1) {
    calls.push(look({ projectId, frames: [frame] }, reader, [first, second][frame]?.signal));
    await inQueue();
  }
  const gone = Promise.all([refused(calls[0]!, 'unavailable'), refused(calls[1]!, 'unavailable')]);
  await refused(look({ projectId }), 'conflict', /already waits for 8 calls/);
  const theirs = look({ projectId, frames: [20] }, other);
  await inQueue();
  assert.equal(renders.length, began + 1, 'the others wait');
  second.abort(); // Leaves the queue without a turn.
  first.abort(); // Ends the render that is running.
  await gone;
  const order: number[] = [];
  for (let turn = 1; turn <= 7; turn += 1) {
    await until(() => renders.length > began + turn);
    assert.equal(renders.length, began + turn + 1);
    order.push(renders.at(-1)!.frames[0]!);
    renders.at(-1)!.finish();
  }
  assert.deepEqual(order, [2, 3, 4, 5, 6, 7, 20]);
  await Promise.all([...calls.slice(2), theirs]);
}

// A render that takes too long ends, and the next one gets its turn. The time in the queue does not count.
{
  const began = renders.length;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const slow = refused(look({ projectId }), 'unavailable', /more than 5 minutes/);
    await until(() => renders.length > began);
    const waiting = look({ projectId }, other);
    await inQueue();
    mock.timers.tick(5 * 60_000 - 1);
    assert(!renders.at(-1)!.signal.aborted);
    mock.timers.tick(1);
    await slow;
    await until(() => renders.length > began + 1);
    mock.timers.tick(5 * 60_000 - 1);
    renders.at(-1)!.finish();
    assert.equal((await waiting).images.length, 4);
  } finally {
    mock.timers.reset();
  }
}

// The service stops: both the render and what waits for it end at once and say why.
{
  const began = renders.length;
  const ended = [look({ projectId }), look({ projectId }, other)].map((call) => refused(call, 'unavailable', /service is stopping/));
  await until(() => renders.length > began);
  instant = true;
  const late = refused(look({ projectId }), 'unavailable', /service is stopping/); // Not at the queue yet.
  await stopFrames();
  await Promise.all([...ended, late]);
  assert.equal(renders.length, began + 1);
  startFrames();
  assert.equal((await look({ projectId })).images.length, 4, 'a service that starts again draws again');
}
console.log('headless frames.verify: ok');
