import assert from 'node:assert/strict';
import { ffmpegThreadArgs, ffmpegThreadCount, pauseMediaProcessesForRestart, spawnMediaProcess, withWindowsHide } from './media-process.ts';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ffmpegBin, ffprobeBin, mediaToolEnv } from './media-binaries.ts';

const previous = process.env.OPENCHATCUT_FFMPEG_THREADS;
try {
  delete process.env.OPENCHATCUT_FFMPEG_THREADS;
  assert.equal(ffmpegThreadCount(8), 6);
  assert.deepEqual(ffmpegThreadArgs(4), ['-threads', '3']);
  process.env.OPENCHATCUT_FFMPEG_THREADS = '2';
  assert.equal(ffmpegThreadCount(16), 2);
  process.env.OPENCHATCUT_FFMPEG_THREADS = '99';
  assert.equal(ffmpegThreadCount(4), 4, 'override must not exceed available cores');
} finally {
  if (previous === undefined) delete process.env.OPENCHATCUT_FFMPEG_THREADS;
  else process.env.OPENCHATCUT_FFMPEG_THREADS = previous;
}

// Media children must never flash a console window in the packaged desktop
// app (GUI process, no console) on Windows.
assert.deepEqual(withWindowsHide(), { windowsHide: true });
assert.deepEqual(
  withWindowsHide({ stdio: ['ignore', 'pipe', 'pipe'] }),
  { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
);

const child = spawnMediaProcess(process.execPath, ['-e', 'setTimeout(() => {}, 100)'], { stdio: 'ignore' });
assert.throws(() => pauseMediaProcessesForRestart(), /仍在运行/);
await once(child, 'close');
const resume = pauseMediaProcessesForRestart();
assert.throws(() => spawnMediaProcess(process.execPath, ['--version'], { stdio: 'ignore' }), /已暂停/);
resume();
await once(spawnMediaProcess(process.execPath, ['--version'], { stdio: 'ignore' }), 'close');

// An .mts recording is MPEG-TS. Without the environment of mediaToolEnv the builds bundled for Linux crash on it.
{
  const folder = mkdtempSync(join(tmpdir(), 'media-process-'));
  const recording = join(folder, 'camera.mts');
  const run = async (command: string, args: string[]) => {
    const tool = spawnMediaProcess(command, ['-v', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [tool.stdout, tool.stderr]) stream.on('data', (chunk: Buffer) => { output += String(chunk); });
    const [code, signal] = await once(tool, 'close');
    assert.deepEqual([code, signal], [0, null], output);
    return output.trim();
  };
  try {
    await run(ffmpegBin(), ['-f', 'lavfi', '-i', 'color=c=black:s=64x64:d=0.2', '-c:v', 'libx264', '-f', 'mpegts', recording]);
    assert.match(await run(ffprobeBin(), ['-show_entries', 'stream=codec_name', '-of', 'csv=p=0', recording]), /^h264/);
    await run(ffmpegBin(), ['-i', recording, '-c', 'copy', join(folder, 'camera.mp4')]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  assert.equal(mediaToolEnv(ffmpegBin(), 'darwin'), undefined);
  assert.equal(mediaToolEnv('/usr/bin/ffmpeg', 'linux'), undefined, 'a build of the user keeps its converters');
}
console.log('media process thread limit, restart admission and windows-hide verification passed');
