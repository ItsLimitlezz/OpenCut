import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { ExportFailureError } from '../../src/export/exportFailure.ts';
import type { ExportPlan } from './export-plan.ts';
import { assertExportDiskSpace, freeDiskBytes } from './export-submission.ts';

// A real project: 1920×1080, 30 fps project of 62,367 frames (34:39). Exported
// at 4K it filled a disk with ~17 GB free at 81%, 80 minutes in.
const GB = 1024 ** 3;
const plan = (scale: number) => ({
  state: { width: 1920, height: 1080, fps: 30 },
  format: 'video',
  scale,
  totalFrames: 62_367,
  durationSeconds: 62_367 / 30,
  retimeFps: undefined,
  videoBitrate: undefined,
}) as unknown as ExportPlan;

assert.throws(() => assertExportDiskSpace(plan(2), 17 * GB), (error: unknown) => {
  assert.ok(error instanceof ExportFailureError);
  assert.equal(error.failure.stage, 'preflight');
  assert.equal(error.failure.code, 'insufficient_disk_space');
  assert.match(error.failure.message, /needs about 4\d\.\d GB.*only 17\.0 GB is free/);
  return true;
}, 'the 4K export is refused before rendering');
assert.doesNotThrow(() => assertExportDiskSpace(plan(1), 17 * GB), 'the same project at 1080p fits');
assert.doesNotThrow(() => assertExportDiskSpace(plan(2), null), 'an unknown free space never blocks an export');

const audioOnly = { ...plan(1), format: 'audio' } as unknown as ExportPlan;
assert.doesNotThrow(() => assertExportDiskSpace(audioOnly, 2 * GB), 'an audio export writes no frames');

// The file itself goes to the library, which can be on a smaller disk than the frames.
assert.throws(() => assertExportDiskSpace(plan(1), 100 * GB, 1.5 * GB), /exported file: it needs about .* only 1\.5 GB free/);
assert.doesNotThrow(() => assertExportDiskSpace(plan(2), 100 * GB, 25 * GB), 'it needs no room for the frames there');

const free = await freeDiskBytes(tmpdir());
assert.ok(free === null || free > 0);
assert.equal(await freeDiskBytes('/no/such/folder'), null);

console.log('export-disk-space.verify: exports the disk cannot hold are refused up front');
