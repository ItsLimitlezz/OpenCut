import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { alignWords, parseVadSpans, planBatches, type Recognition } from './words.ts';

const heard = (language: string, ...segments: [text: string, startMs: number, alignedMs: number][][]): Recognition => ({
  result: { language },
  transcription: segments.map((tokens) => ({
    text: latin1(tokens.map(([text]) => text).join('')),
    tokens: tokens.map(([text, from, aligned]) => ({ text: latin1(text), offsets: { from }, t_dtw: aligned < 0 ? -1 : aligned / 10 })),
  })),
});
/** The shape in which the file is read: one character per byte. */
function latin1(text: string): string {
  return Buffer.from(text).toString('latin1');
}
const texts = (words: readonly { text: string }[]) => words.map(({ text }) => text);

// Real output for a recording with pauses, in which whisper's own times are wrong: it puts
// "Good" half a second early, and its last word ends after the recording does.
const spans = parseVadSpans(`
Detected 4 speech segments:
Speech segment 0: start = 16.00, end = 2662.00
Speech segment 1: start = 2800.00, end = 3728.00
Speech segment 2: start = 3930.00, end = 4288.00
Speech segment 3: start = 4311.00, end = 4502.00
`);
assert.deepEqual(spans[1], { start: 28_000, end: 37_280 });
const recording = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/wildfires.json'), 'latin1')) as Recognition;
const words = alignWords(recording, spans, 0);
assert.equal(words.length, 120);
const near = (text: string, after: number, expected: number) => {
  const start = words.find((word) => word.text === text && word.start > after)?.start ?? NaN;
  assert.ok(Math.abs(start - expected) <= 200, `"${text}" starts at ${start}, expected about ${expected}`);
};
near('Good', 27_000, 28_000);
near('Well,', 0, 39_300);
near('and', 42_900, 43_110);
assert.equal(words.at(-1)!.end, 45_020);
assert.ok(words.some(({ text }) => text === "what's"), 'the parts of a word are joined');
for (const [index, word] of words.entries()) {
  assert.ok(word.end > word.start, `${word.text} has a length`);
  assert.ok(word.end <= (words[index + 1]?.start ?? Infinity), `${word.text} ends before the next word`);
}
// The pause between two words is what silence removal cuts, so it must be all of the silence.
const beforePause = words.findIndex(({ start }) => start >= 28_000) - 1;
assert.equal(words[beforePause]!.end, 26_620);

// A batch has times of its own.
const span = { start: 100_000, end: 102_000 };
assert.deepEqual(
  alignWords(heard('en', [['[_BEG_]', 0, -1], [' Hello', 0, 640], [' there', 900, 1240], ['.', 1300, 1400]]), [span], 99_800),
  [
    { text: 'Hello', start: 100_000, end: 100_900, speaker: null },
    { text: 'there.', start: 100_900, end: 102_000, speaker: null },
  ],
  'the first word gets the sound before it, and the last one lasts until the voice stops',
);
assert.equal(alignWords(heard('en', [[' Hello', 700, -1]]), [span], 99_800)[0]!.start, 100_500, 'without alignment the own time counts');

// Chinese has no spaces, and a token can hold part of a character.
const [first, second, third] = [...Buffer.from('聲')].map((byte) => String.fromCharCode(byte));
const chinese = heard('zh', [['你好', 0, 300], [',', 400, 500], ['我', 600, 700]]);
const split = [first!, second! + third!].map((text) => ({ text, offsets: { from: 900 }, t_dtw: 100 }));
assert.deepEqual(
  texts(alignWords({ ...chinese, transcription: [...chinese.transcription, { text: '', tokens: split }] }, [{ start: 0, end: 2_000 }], 0)),
  ['你好,', '我', '聲'],
);

// Whisper fills silence and noise with text.
assert.deepEqual(texts(alignWords(heard('en',
  [[' [', 0, 100], ['Music', 0, 100], [']', 0, 100]],
  [[' (', 0, 100], ['bell', 0, 100], [')', 0, 100], [' (', 0, 100], ['bell', 0, 100], [')', 0, 100]],
  [[` ${'!'.repeat(40)}`, 0, 100]],
  [[' Real', 0, 900], [' Invented', 2_000, 3_500]],
), [{ start: 0, end: 2_000 }], 0)), ['Real']);
assert.deepEqual(texts(alignWords(heard('en', [[' (laughs)', 0, 300], [' Thanks', 0, 600], [' (applause)', 0, 900]]),
  [{ start: 0, end: 2_000 }], 0)), ['(laughs)', 'Thanks', '(applause)'], 'speech between two notes stays');
// Words pushed together at one moment stay in order, each with a length.
const crowded = alignWords(heard('en', [[' a', 0, 1_990], [' b', 0, 1_990], [' c', 0, 1_800]]), [{ start: 0, end: 2_000 }], 0);
assert.deepEqual(texts(crowded), ['a', 'b', 'c']);
assert.ok(crowded.every(({ start, end }, index) => end > start && end <= (crowded[index + 1]?.start ?? Infinity)));

assert.deepEqual(parseVadSpans('\nDetected 0 speech segments:\n'), []);
assert.throws(() => parseVadSpans(''), /unexpected answer/);
assert.throws(() => parseVadSpans('Detected 2 speech segments:\nSpeech segment 0: start = 1.00, end = 2.00'), /unexpected answer/);

// Batches end in a pause, and never contain a long silence.
assert.deepEqual(planBatches([]), []);
assert.deepEqual(
  planBatches([{ start: 100, end: 1_000 }, { start: 10_900, end: 12_000 }, { start: 22_001, end: 23_000 }])
    .map((batch) => [batch.start, batch.end, batch.spans.length]),
  [[0, 12_200, 2], [21_801, 23_200, 1]],
);
const minute = (index: number, pause: number) => ({ start: index * 60_000, end: (index + 1) * 60_000 - pause });
assert.deepEqual(
  planBatches([0, 1, 2, 3, 4, 5, 6, 7].map((index) => minute(index, index === 5 ? 700 : 300))).map((batch) => batch.spans.length),
  [6, 2],
  'after five minutes the first real pause ends a batch',
);

console.log('speech words: times, joined tokens, invented text and batches hold');
