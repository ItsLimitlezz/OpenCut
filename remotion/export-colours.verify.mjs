// The colours of a finished video: players take HD video for BT.709, so it has to be encoded that way and say so.
// With another matrix every export looks a bit wrong, green most of all. Each format is read back as a player does.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { renderClip, renderTimeline, setUploadsDirProvider } from './render.mjs';
import { disposeServeBundle } from './serve-bundle.mjs';

const run = promisify(execFile);
const WIDTH = 320;
const HEIGHT = 180;
const SOFTWARE_H264 = { id: 'libx264', label: 'Software (libx264)', hardware: false, transport: 'server' };
/** What compression and 8 bits may change. The wrong matrix moves green by about 40. */
const TOLERANCE = 9;
const COLOURS = [[220, 30, 30], [30, 200, 60], [40, 60, 210], [230, 220, 40], [128, 128, 128]];
const BAR = WIDTH / COLOURS.length;

const directory = await mkdtemp(join(tmpdir(), 'openchatcut-export-colours-'));
const file = (name) => join(directory, name);
const hex = (colour) => `0x${colour.map((value) => value.toString(16).padStart(2, '0')).join('')}`;

/** The middle of each bar in the second frame. */
async function coloursIn(path) {
  const { stdout } = await run(ffmpegPath, [
    '-v', 'error', '-i', path, '-vf', 'select=eq(n\\,1),scale=in_color_matrix=bt709:in_range=tv,format=rgb24', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(stdout.length, WIDTH * HEIGHT * 3, `${path} has no second frame`);
  return COLOURS.map((_, index) => {
    const at = (HEIGHT / 2 * WIDTH + Math.round((index + 0.5) * BAR)) * 3;
    return [...stdout.subarray(at, at + 3)];
  });
}
/** Its line about the video, which has the pixel format and the colours that the file names. */
async function describe(path) {
  const { stderr } = await run(ffmpegPath, ['-i', path]).catch((error) => error);
  return /Video: .*/.exec(stderr)[0];
}

try {
  setUploadsDirProvider(() => directory);
  process.env.OPENCHATCUT_DISABLE_HARDWARE_ENCODING = '1';
  const bars = COLOURS.map((colour, index) => `drawbox=x=${index * BAR}:y=0:w=${BAR}:h=${HEIGHT}:color=${hex(colour)}:t=fill`).join(',');
  await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=${WIDTH}x${HEIGHT}:r=30:d=0.5,format=gbrp,${bars},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`,
    '-c:v', 'libx264', '-crf', '4', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', file('camera.mp4')]);
  const state = {
    id: 'colours', fps: 30, width: WIDTH, height: HEIGHT, fit: 'contain', selectedId: null, selectedIds: [], assets: [],
    tracks: { V1: { kind: 'video' } }, trackOrder: ['V1'],
    items: [{
      id: 'camera', name: 'camera', kind: 'video', src: '/media/uploads/camera.mp4', track: 'V1',
      startFrame: 0, durationInFrames: 6, srcInFrame: 0, playbackRate: 1, width: WIDTH, height: HEIGHT,
    }],
  };
  const wrong = [];
  const check = async (name, outputLocation) => {
    const shown = await coloursIn(outputLocation);
    const furthest = Math.max(...shown.flatMap((colour, index) => colour.map((value, channel) => Math.abs(value - COLOURS[index][channel]))));
    const says = await describe(outputLocation);
    console.log(`  ${name}: off by at most ${furthest}. ${says}`);
    if (furthest > TOLERANCE) wrong.push(`${name} shows ${JSON.stringify(shown)} for ${JSON.stringify(COLOURS)}`);
    if (!/\bbt709\b/.test(says) || /unknown\/|bt470|smpte170/.test(says)) wrong.push(`${name} does not say that it is BT.709: ${says}`);
  };
  await check('the source', file('camera.mp4'));
  for (const [codec, extension] of [['h264', 'mp4'], ['vp8', 'webm'], ['prores', 'mov']]) {
    const output = file(`timeline.${extension}`);
    await renderTimeline({ state, outputLocation: output, codec, videoBitrate: 8_000_000, ...(codec === 'h264' ? { h264Profile: SOFTWARE_H264 } : {}) });
    await check(`${codec} timeline`, output);
  }
  for (const [codec, extension] of [['vp8', 'webm'], ['prores', 'mov']]) {
    const output = file(`clip.${extension}`);
    await renderClip({ state, outputLocation: output, codec, transparent: true });
    await check(`${codec} clip with transparency`, output);
  }
  // The way to other colours must not lose what is transparent: here the left half.
  await run(ffmpegPath, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black@0.0:s=${WIDTH}x${HEIGHT}:r=30:d=0.5,format=rgba,drawbox=x=${WIDTH / 2}:y=0:w=${WIDTH / 2}:h=${HEIGHT}:color=white@1.0:t=fill:replace=1`,
    '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-metadata:s:v:0', 'alpha_mode=1', '-auto-alt-ref', '0', file('half.webm')]);
  for (const [codec, extension] of [['vp8', 'webm'], ['prores', 'mov']]) {
    const output = file(`half-${codec}.${extension}`);
    await renderClip({ state: { ...state, items: [{ ...state.items[0], src: '/media/uploads/half.webm' }] }, outputLocation: output, codec, transparent: true });
    const { stdout } = await run(ffmpegPath, [
      '-v', 'error', ...(codec === 'vp8' ? ['-c:v', 'libvpx'] : []), '-i', output, '-vf', 'alphaextract,format=gray', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1',
    ], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });
    const [left, right] = [0.25, 0.75].map((part) => stdout[HEIGHT / 2 * WIDTH + WIDTH * part]);
    console.log(`  ${codec} clip: ${left} on the transparent side, ${right} on the other`);
    if (left > 8 || right < 247) wrong.push(`${codec} lost its transparency: ${left} and ${right}`);
  }
  assert.deepEqual(wrong, []);
  console.log('export-colours.verify: ok');
} finally {
  await disposeServeBundle();
  await rm(directory, { recursive: true, force: true });
}
process.exit();
