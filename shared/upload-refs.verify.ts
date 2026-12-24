import assert from 'node:assert/strict';
import { uploadNamesIn } from './upload-refs.ts';

const names = (value: unknown) => [...uploadNamesIn(value)].sort();

// Wherever it is, also in a document whose format nobody here knows.
assert.deepEqual(names({
  version: 999,
  assets: [{ src: '/media/uploads/a.mp4' }],
  timelines: [{ items: [{ denoisedSrc: '/media/uploads/b.wav?v=2', deeper: [[{ lut: '/media/uploads/c.cube#x' }]] }] }],
  '/media/uploads/key.png': true,
}), ['a.mp4', 'b.wav', 'c.cube', 'key.png']);
assert.deepEqual(names('/media/uploads/plain.mp4'), ['plain.mp4']);
for (const empty of [null, undefined, 7, {}, [], '', '/media/uploads/', 'media/uploads']) assert.deepEqual(names(empty), []);

// The name on disk, which is the decoded one. A source may have anything but a slash in it.
assert.deepEqual(names(['/media/uploads/my%20clip%20%C3%A9.mp4', '/media/uploads/my "best" clip.mp4', '/media/uploads/100%.mp4', '/media/uploads/视频.mp4']),
  ['100%.mp4', 'my "best" clip.mp4', 'my clip é.mp4', '视频.mp4']);

// Several in one text, and JSON kept as text.
assert.deepEqual(names('/media/uploads/a.mp4 and /media/uploads/b.mp4'), ['a.mp4', 'b.mp4']);
assert.deepEqual(names(JSON.stringify({ src: '/media/uploads/a.mp4' })), ['a.mp4']);
assert.deepEqual(names('See [it](/media/uploads/a.mp4) or http://localhost/media/uploads/b.mp4?x'), ['a.mp4', 'b.mp4']);

// Punctuation around a source in text is not part of its name, and code may put a name together.
assert.deepEqual(names('Saved /media/uploads/a.mp4, `/media/uploads/b.mp4`; then /media/uploads/c.mp4.'), ['a.mp4', 'b.mp4', 'c.mp4']);
const code = { src: '/media/uploads/a.mp4', code: 'const url = `/media/uploads/${name}.png`;' };
assert.deepEqual([...uploadNamesIn(code, 'sources')], ['a.mp4']);

// Nothing outside the media folder.
assert.deepEqual(names(['/media/uploads/../secret', '/media/uploads/%2e%2e%2fsecret', '/media/uploads/.hidden']), []);

console.log('upload-refs.verify: ok');
