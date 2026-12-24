// Turns the output of whisper.cpp and its speech detector into words with times. All times are
// milliseconds of the source.
import { OPENS_WORD } from '../../desktop/native-asr-utils.ts';
import { isDegenerateAsrText } from '../../src/transcript/asr-output.ts';
import type { TranscriptWord } from '../../src/transcript/types.ts';
import { SpeechError } from './process.ts';

export interface Span {
  readonly start: number;
  readonly end: number;
}

/** A part of the audio that is recognised on its own. */
export interface Batch extends Span {
  readonly spans: readonly Span[];
}

/** What whisper-cli writes with -ojf and -dtw, read as latin1: a token can end inside a UTF-8 character. */
export interface Recognition {
  readonly result: { readonly language: string };
  readonly transcription: readonly {
    readonly text: string;
    readonly tokens: readonly {
      readonly text: string;
      readonly offsets: { readonly from: number };
      /** Hundredths of a second, or -1 where the alignment found nothing. */
      readonly t_dtw: number;
    }[];
  }[];
}

/** Start a new batch at a real pause once one is this long, so that a restart repeats little. */
const BATCH_MS = 5 * 60_000;
const PAUSE_MS = 500;
/** Whisper invents text in silences longer than this. */
const SILENCE_MS = 10_000;
/** Kept around a batch, so that its first and last sounds are whole. Less than half of PAUSE_MS. */
const MARGIN_MS = 200;

/**
 * The alignment marks a word this long after it begins. Measured: with base and small models, the
 * boundaries that this gives lie where the voice is quietest.
 */
const ALIGNMENT_LAG_MS = 140;
/** Speech that begins this close before its first word belongs to that word. */
const ONSET_MS = 400;
/** A word further than this from any speech was invented. */
const OUTSIDE_SPEECH_MS = 300;
const SHORTEST_WORD_MS = 20;

const SPLIT_CHARACTER = /(?:[\xC2-\xF4]|[\xE0-\xF4][\x80-\xBF]|[\xF0-\xF4][\x80-\xBF]{2})$/;
/** "[Music]" and "(bell) (bell)" describe sounds. "(laughs) Thanks (applause)" also holds speech. */
const SOUND_NOTE = /^(?:\s*[[(（【][^\])）】]*[\])）】])+$/u;

export function parseVadSpans(output: string): Span[] {
  const count = /Detected (\d+) speech segments/.exec(output)?.[1];
  const spans = Array.from(
    output.matchAll(/^Speech segment \d+: start = ([\d.]+), end = ([\d.]+)/gm),
    ([, start, end]) => ({ start: Math.round(Number(start) * 10), end: Math.round(Number(end) * 10) }),
  );
  // Output that is not understood must not pass for silence.
  if (Number(count) !== spans.length) {
    throw new SpeechError('recognition_failed', 'The speech detector gave an unexpected answer. Install whisper.cpp again with npm run sync:whisper-cli.');
  }
  return spans;
}

export function planBatches(spans: readonly Span[]): Batch[] {
  const batches: { start: number; end: number; spans: Span[] }[] = [];
  for (const span of spans) {
    const batch = batches.at(-1);
    const previous = batch?.spans.at(-1);
    const pause = previous ? span.start - previous.end : Infinity;
    if (!batch || pause > SILENCE_MS || (pause >= PAUSE_MS && span.start - batch.start >= BATCH_MS)) {
      batches.push({ start: Math.max(0, span.start - MARGIN_MS), end: span.end + MARGIN_MS, spans: [span] });
    } else {
      batch.spans.push(span);
      batch.end = span.end + MARGIN_MS;
    }
  }
  return batches;
}

interface HeardWord {
  text: string;
  aligned: number;
}

function heardWords(recognition: Recognition): HeardWord[] {
  const words: HeardWord[] = [];
  for (const segment of recognition.transcription) {
    if (SOUND_NOTE.test(Buffer.from(segment.text, 'latin1').toString().trim())) continue;
    let continues = false;
    let bytes = '';
    let first: Recognition['transcription'][number]['tokens'][number] | undefined;
    for (const token of segment.tokens) {
      // [_BEG_], [_TT_250] and the like are marks of the model.
      if (!token.text || token.text.startsWith('[_')) continue;
      first ??= token;
      bytes += token.text;
      if (SPLIT_CHARACTER.test(bytes)) continue;
      const text = Buffer.from(bytes, 'latin1').toString();
      const word = continues && !OPENS_WORD.test(text) ? words.at(-1) : undefined;
      if (word) word.text += text;
      else words.push({ text, aligned: first.t_dtw < 0 ? first.offsets.from + ALIGNMENT_LAG_MS : first.t_dtw * 10 });
      continues = true;
      bytes = '';
      first = undefined;
    }
  }
  return words.filter(({ text }) => text.trim() && !isDegenerateAsrText(text));
}

/**
 * The words of one batch, which starts at `offsetMs`. Their starts come from the alignment, because
 * whisper's own times can be two seconds early after a pause. Their ends come from the next word or
 * the end of the detected speech, so the time between two words is silence.
 */
export function alignWords(recognition: Recognition, spans: readonly Span[], offsetMs: number): TranscriptWord[] {
  const placed: { text: string; start: number; span: Span }[] = [];
  for (const word of heardWords(recognition)) {
    const aligned = word.aligned + offsetMs;
    const distance = (span: Span) => Math.max(span.start - aligned, aligned - span.end, 0);
    const span = spans.reduce((nearest, other) => (distance(other) < distance(nearest) ? other : nearest));
    if (distance(span) > OUTSIDE_SPEECH_MS) continue;
    const previous = placed.at(-1);
    let start = Math.min(aligned - ALIGNMENT_LAG_MS, span.end - SHORTEST_WORD_MS);
    if (start < span.start + (previous?.span === span ? 0 : ONSET_MS)) start = span.start;
    if (previous) start = Math.max(start, previous.start + SHORTEST_WORD_MS);
    placed.push({ text: word.text.trim(), start, span });
  }
  return placed.map(({ text, start, span }, index) => ({
    text,
    start,
    end: Math.max(start + SHORTEST_WORD_MS, Math.min(span.end, placed[index + 1]?.start ?? Infinity)),
    speaker: null,
  }));
}
