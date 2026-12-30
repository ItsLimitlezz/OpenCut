import assert from 'node:assert/strict';
import { recordedLength, withDuration } from './webmDuration';

const bytes = (...parts: Array<number | number[] | Uint8Array>): Uint8Array => new Uint8Array(parts.flatMap((part) => (typeof part === 'number' ? [part] : [...part])));
const sized = (id: number[], body: Uint8Array): Uint8Array => bytes(id, [0x10, (body.length >> 16) & 255, (body.length >> 8) & 255, body.length & 255], body);
const two = (value: number) => [(value >> 8) & 255, value & 255];
const block = (track: number, time: number, size = 40) => sized([0xa3], bytes(0x80 | track, two(time), 0x80, new Uint8Array(size).fill(0x1f)));
const cluster = (time: number, ...blocks: Uint8Array[]) => sized([0x1f, 0x43, 0xb6, 0x75], bytes(sized([0xe7], bytes(two(time))), ...blocks));

const OPEN = [0x01, 255, 255, 255, 255, 255, 255, 255];
const EBML = sized([0x1a, 0x45, 0xdf, 0xa3], bytes([0x42, 0x82, 0x84], [...Buffer.from('webm')]));
const SCALE = bytes([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
const info = (...parts: Uint8Array[]) => sized([0x15, 0x49, 0xa9, 0x66], bytes(SCALE, ...parts));
const TRACKS = sized([0x16, 0x54, 0xae, 0x6b], new Uint8Array(60));
const segment = (...parts: Uint8Array[]) => bytes(EBML, [0x18, 0x53, 0x80, 0x67], OPEN, ...parts);
const file = (content: Uint8Array, type = 'video/webm;codecs=vp8,opus') => new Blob([content as Uint8Array<ArrayBuffer>], { type });

async function durationOf(blob: Blob): Promise<number | null> {
  const content = Buffer.from(await blob.arrayBuffer());
  const at = content.indexOf(Buffer.from([0x44, 0x89, 0x88]));
  return at < 0 ? null : content.readDoubleBE(at + 3);
}

// The last block of the sound begins last, and lasts as long as the one before it.
const clusters = [
  cluster(0, block(1, 0), block(2, 10), block(1, 33)),
  cluster(1020, block(1, 0), block(2, 0), block(1, 33), block(2, 60), block(1, 67), block(2, 120)),
];
const recording = segment(info(), TRACKS, ...clusters);
const fixed = await withDuration(file(recording));
assert.equal(await durationOf(fixed), 1020 + 120 + 60);
assert.equal(await durationOf(await withDuration(file(recording), 900)), 1200, 'never shorter than what is in the file');
assert.equal(await durationOf(await withDuration(file(recording), 4500)), 4500, 'the last picture stays until the end');
assert.equal(await recordedLength(file(recording)), 1200);
assert.equal(fixed.type, 'video/webm;codecs=vp8,opus');
assert.equal(fixed.size, recording.length + 11);
const content = Buffer.from(await fixed.arrayBuffer());
assert.ok(content.subarray(content.indexOf(Buffer.from([0x16, 0x54, 0xae, 0x6b]))).equals(Buffer.from(bytes(TRACKS, ...clusters))), 'the pictures and the sound stay as they are');

// A file cut off in the middle of a block, as after a crash.
const cut = segment(info(), TRACKS, clusters[0]!, clusters[1]!.subarray(0, clusters[1]!.length - 70));
assert.equal(await durationOf(await withDuration(file(cut))), 1020 + 60 + 60);

// The beginning of the last cluster is further back than the first look at the end of the file.
const big = segment(info(), TRACKS, clusters[0]!, cluster(1020, block(1, 0, 9 * 1024 * 1024), block(1, 33)));
assert.equal(await durationOf(await withDuration(file(big))), 1020 + 33 + 33);

// These bytes look like the beginning of a cluster, inside a picture.
const decoy = segment(info(), TRACKS, cluster(2000, block(1, 0), sized([0xa3], bytes(0x81, two(40), 0x80, [0x1f, 0x43, 0xb6, 0x75, 0x81, 0x00], new Uint8Array(30)))));
assert.equal(await durationOf(await withDuration(file(decoy))), 2000 + 40 + 40);

// These come back untouched.
const seekHead = sized([0x11, 0x4d, 0x9b, 0x74], new Uint8Array(20));
const untouched: Array<[string, Blob]> = [
  ['a file that has a length', file(segment(info(bytes([0x44, 0x89, 0x88], new Uint8Array(8))), TRACKS, ...clusters))],
  ['a file with an index of positions', file(segment(seekHead, info(), TRACKS, ...clusters))],
  ['a file without pictures or sound', file(segment(info(), TRACKS))],
  ['an MP4 file', file(recording, 'video/mp4')],
  ['something else', file(new Uint8Array(500).fill(7))],
  ['nothing', file(new Uint8Array(0))],
];
for (const [name, blob] of untouched) assert.deepEqual([await withDuration(blob), await recordedLength(blob)], [blob, null], name);
console.log('webm duration ok');
