// Stands in for the two programs of whisper.cpp in the verifies of transcriptions. It hears the
// words of test-tones.ts, and answers in the form of the real programs.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { heardTones } from './test-tones.ts';

const [program, folder, ...args] = process.argv.slice(2) as [string, string, ...string[]];
const option = (name: string) => args[args.indexOf(name) + 1]!;
const wav = readFileSync(option('-f'));
const tones = heardTones(new Int16Array(new Uint8Array(wav.subarray(44)).buffer));

if (program === 'whisper-vad-speech-segments') {
  const spans: Array<{ start: number; end: number }> = [];
  for (const { start, end } of tones) {
    const span = spans.at(-1);
    if (span && start - span.end < 300) span.end = end;
    else spans.push({ start, end });
  }
  console.log(`Detected ${spans.length} speech segments:`);
  spans.forEach(({ start, end }, index) => console.log(`Speech segment ${index}: start = ${start / 10}, end = ${end / 10}`));
} else {
  const words = tones.map(({ word }) => word);
  appendFileSync(`${folder}/runs`, `${process.pid} ${words.join(' ')}\n`);
  console.error('whisper_print_progress_callback: progress =  50%');
  // Named in this file, a word is so hard to understand that it takes until the file is gone.
  const held = () => {
    try { return readFileSync(`${folder}/hold`, 'utf8'); } catch { return ''; }
  };
  while (words.includes(held())) await delay(20);
  writeFileSync(`${option('-of')}.json`, JSON.stringify({
    result: { language: option('-l') === 'auto' ? 'en' : option('-l') },
    transcription: [{
      text: words.join(' '),
      // The alignment of the real one is about this much late.
      tokens: tones.map(({ word, start }) => ({ text: ` ${word}`, offsets: { from: start }, t_dtw: Math.round((start + 140) / 10) })),
    }],
  }));
}
