// A language that a program can hear: every word is a tone of its own. Sound made of it is
// recognised by test-recogniser.ts, and a verify can tell which words an export still has.
import { writeFileSync } from 'node:fs';

/** Each word with its pitch in Hz. */
const PITCH: Readonly<Record<string, number>> = {
  welcome: 400, um: 520, everyone: 640, we: 760, start: 880, here: 1000, today: 1120, uh: 1240, tomorrow: 1360, goodbye: 1480,
};
export const FPS = 30;
/** Length of a word in frames. */
export const WORD_FRAMES = 12;
const RATE = 16_000;
const VOLUME = 8_000;

/** Write a 16 kHz mono WAV of words given as "word@frame", at 30 frames per second. */
export function writeSpeech(path: string, script: string, frames: number): void {
  const samples = new Int16Array((frames / FPS) * RATE);
  for (const [word, frame] of script.split(/\s+/).filter(Boolean).map((entry) => entry.split('@') as [string, string])) {
    const start = Math.round((Number(frame) / FPS) * RATE);
    for (let index = 0; index < (WORD_FRAMES / FPS) * RATE; index += 1) {
      samples[start + index] = Math.round(Math.sin((2 * Math.PI * PITCH[word]! * index) / RATE) * VOLUME);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.byteLength, 40);
  writeFileSync(path, Buffer.concat([header, Buffer.from(samples.buffer)]));
}

export interface Tone {
  readonly word: string;
  /** In milliseconds, right to about 5. */
  readonly start: number;
  readonly end: number;
}

const HOP_MS = 5;
const WINDOW_MS = 20;

/** The loudness of one pitch in a window of samples (Goertzel). */
function loudness(samples: Int16Array, from: number, length: number, pitch: number): number {
  const factor = 2 * Math.cos((2 * Math.PI * pitch) / RATE);
  let [last, before] = [0, 0];
  for (let index = from; index < from + length; index += 1) [last, before] = [samples[index]! + factor * last - before, last];
  return (2 * Math.sqrt(last * last + before * before - factor * last * before)) / length;
}

/** The words in 16 kHz mono samples, also very short pieces of them. */
export function heardTones(samples: Int16Array): Tone[] {
  const tones: Array<{ word: string; start: number; end: number }> = [];
  const length = (WINDOW_MS / 1000) * RATE;
  for (let from = 0, ms = WINDOW_MS / 2; from + length <= samples.length; from += (HOP_MS / 1000) * RATE, ms += HOP_MS) {
    const [word, volume] = Object.entries(PITCH)
      .map(([name, pitch]) => [name, loudness(samples, from, length, pitch)] as const)
      .reduce((loudest, other) => (other[1] > loudest[1] ? other : loudest));
    // Half: where a tone begins or ends, it fills half of the window.
    if (volume < VOLUME / 2) continue;
    const previous = tones.at(-1);
    if (previous?.word === word && previous.end === ms - HOP_MS) previous.end = ms;
    else tones.push({ word, start: ms, end: ms });
  }
  return tones;
}
