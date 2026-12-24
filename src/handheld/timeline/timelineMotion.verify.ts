// Finger rules, the shuttle/coast loop and the rendered stretch, without a browser.
import assert from 'node:assert/strict';
import { centeredFrameWindow, foldSlivers, LIVE_SCALE_MIN, RECENTER_PX } from './handheldTimelineGeometry';
import { createPlayheadMotion } from './playheadMotion';
import { createTimelineGestures } from './touchGestures';

function gestures() {
  const log: Array<[string, number]> = [];
  const add = (name: string) => (value = 0) => { log.push([name, Math.round(value * 100) / 100]); };
  return {
    log,
    names: () => [...new Set(log.map(([name]) => name))],
    touch: createTimelineGestures({
      capture: add('capture'), onScrubStart: add('start'), onScrub: add('scrub'), onScrubEnd: add('end'),
      onPinch: add('pinch'), onTrackPan: add('pan'),
    }),
  };
}

{
  const { touch, log } = gestures();
  touch.down(1, 100, 50, 0);
  touch.move(1, 105, 52, 10);
  touch.up(1, 20);
  assert.deepEqual(log, [], 'an unsteady tap is not a scrub');
}
{
  const { touch, log } = gestures();
  touch.down(1, 100, 50, 0);
  touch.move(1, 110, 50, 16);
  touch.move(1, 140, 90, 32);
  touch.up(1, 200);
  assert.deepEqual(log, [['capture', 1], ['start', 0], ['scrub', 30], ['end', 0]],
    'scrubbing starts at the slop, follows x only, and a rested finger does not flick');
}
{
  const { touch, log } = gestures();
  touch.down(1, 400, 50, 0);
  for (let i = 1; i <= 6; i += 1) touch.move(1, 400 - i * 20, 50, i * 10);
  touch.up(1, 65);
  const [name, velocity] = log.at(-1)!;
  assert.equal(name, 'end');
  assert.ok(velocity < -1500, `a flick keeps its direction and speed: ${velocity}`);
}
{
  const { touch, log, names } = gestures();
  touch.down(1, 100, 100, 0);
  touch.down(2, 200, 100, 5);
  touch.move(2, 240, 102, 20);
  touch.move(2, 300, 130, 30);
  assert.deepEqual(names(), ['capture', 'pinch'], 'a pinch does not also pan');
  const zoom = log.filter(([name]) => name === 'pinch').reduce((product, [, value]) => product * value, 1);
  assert.ok(Math.abs(zoom - 2) < 0.1, `distance 100 → 200 doubles the scale: ${zoom}`);
  touch.up(2, 40);
  touch.move(1, 10, 100, 50);
  assert.deepEqual(names(), ['capture', 'pinch'], 'the finger left behind does not scrub');
  touch.up(1, 60);
  touch.down(3, 100, 100, 70);
  touch.move(3, 150, 100, 80);
  assert.ok(names().includes('start'), 'a new touch scrubs again');
}
{
  const { touch, log, names } = gestures();
  touch.down(1, 100, 100, 0);
  touch.down(2, 200, 100, 5);
  touch.move(1, 100, 80, 20);
  touch.move(2, 202, 80, 25);
  assert.deepEqual(names(), ['capture', 'pan'], 'two fingers moving together pan the tracks');
  assert.equal(log.filter(([name]) => name === 'pan').reduce((sum, [, value]) => sum + value, 0), -20);
}
{
  // Fingers held diagonally report one after the other, so the first half of each step looks like a pinch.
  const { touch, names } = gestures();
  touch.down(1, 100, 100, 0);
  touch.down(2, 170, 170, 5);
  for (let i = 1; i <= 3; i += 1) {
    touch.move(1, 100, 100 + i * 15, i * 16);
    touch.move(2, 170, 170 + i * 15, i * 16);
  }
  assert.deepEqual(names(), ['capture', 'pan'], 'a quick pan with diagonal fingers is not a pinch');
}
{
  const { touch, names } = gestures();
  touch.down(1, 100, 100, 0);
  touch.down(2, 200, 100, 5);
  touch.up(2, 10);
  touch.down(2, 200, 100, 20);
  touch.move(2, 215, 100, 30);
  touch.move(2, 260, 100, 40);
  assert.deepEqual(names(), ['capture', 'pinch'], 'pinching again next to a resting thumb works');
}

// ── motion loop ─────────────────────────────────────────────────────────────
function player(start: number, last: number) {
  let frame = start;
  let now = 1000;
  const queue: Array<(now: number) => void> = [];
  const seeks: number[] = [];
  const motion = createPlayheadMotion({
    getFrame: () => frame, getLastFrame: () => last,
    seek: (next) => { frame = next; seeks.push(next); },
    requestFrame: (callback) => queue.push(callback),
    cancelFrame: () => { queue.length = 0; },
  });
  return {
    motion, seeks, queue, get frame() { return frame; },
    advance(ms: number, step = 16) {
      for (let elapsed = 0; elapsed < ms; elapsed += step) { now += step; queue.shift()?.(now); }
    },
  };
}
{
  const p = player(100, 10_000);
  p.motion.run(60);
  p.advance(1000);
  assert.ok(Math.abs(p.frame - 160) <= 2, `60 frames per second for one second: ${p.frame}`);
  p.motion.run(30);
  assert.equal(p.queue.length, 1, 'changing pressure keeps one loop');
  p.motion.run(0);
  assert.equal(p.queue.length, 0, 'releasing the trigger stops the loop');
  const seeks = p.seeks.length;
  p.motion.run(1);
  p.advance(500);
  assert.equal(p.seeks.length, seeks, 'the player is not asked for the same frame again');
}
{
  const p = player(5, 100);
  p.motion.run(-240);
  p.advance(500);
  assert.equal(p.frame, 0);
  assert.equal(p.motion.moving, false, 'the loop ends at the start of the timeline');
}
{
  const p = player(0, 100_000);
  p.motion.run(300, true);
  p.advance(5000);
  assert.equal(p.motion.moving, false, 'a flick comes to rest by itself');
  assert.ok(p.frame > 60 && p.frame < 150, `and glides a sensible distance: ${p.frame}`);
}

// ── rendered stretch ────────────────────────────────────────────────────────
for (const width of [1280, 1920]) {
  for (const px of [0.03, 1.2, 7.2]) {
    const center = 50_000;
    const { startFrame, endFrame } = centeredFrameWindow(center, width, px);
    // Worst case: drifted to the recentre threshold while a pinch has shrunk the content.
    const reach = (width / 2 + RECENTER_PX) / (px * LIVE_SCALE_MIN);
    assert.ok(startFrame <= Math.max(0, center - reach) && endFrame >= center + reach, `no blank edge at ${width}px, ${px}px/frame`);
    assert.ok((endFrame - startFrame) * px < width * 2.5 + 1000, 'and not much more than the screen is rendered');
  }
}

// ── slivers ─────────────────────────────────────────────────────────────────
{
  const at = (startFrame: number, durationInFrames = 10) => ({ startFrame, durationInFrames });
  const blocks = [at(20), at(0), at(10), at(60), at(70, 100)];
  assert.deepEqual(foldSlivers(blocks, 1), { wide: [at(0), at(10), at(20), at(60), at(70, 100)], runs: [] });
  assert.deepEqual(foldSlivers(blocks, 0.1), {
    wide: [at(70, 100)], runs: [{ first: at(0), endFrame: 30 }, { first: at(60), endFrame: 70 }],
  }, 'touching slivers share a run; a visible gap ends it');
  const { wide, runs } = foldSlivers(blocks, 0.1, (block) => block.startFrame === 10);
  assert.deepEqual([wide.length, runs.map((run) => run.first.startFrame)], [2, [0, 20, 60]], 'a kept block splits its run');
}

console.log('timelineMotion.verify: gestures, motion loop and rendered stretch passed');
