// Recognises the speech in a media file with the local whisper.cpp. It needs no network and no
// service state, so it can run in a worker process.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { whisperLanguage } from '../../desktop/native-asr-utils.ts';
import { joinTranscriptWords } from '../../src/transcript/phrases.ts';
import type { TranscriptWord } from '../../src/transcript/types.ts';
import { ffmpegBin, ffprobeBin, sileroVadBin, whisperCliBin, whisperVadBin } from '../media-binaries.ts';
import { ffmpegThreadCount } from '../media-process.ts';
import { installedSpeechModel, type SpeechModel } from './model.ts';
import { runSpeechTool, SpeechError } from './process.ts';
import { alignWords, parseVadSpans, planBatches, type Batch, type Recognition } from './words.ts';

export { SpeechError, type SpeechErrorCode } from './process.ts';

export interface SpeechProgress {
  readonly phase: 'audio' | 'speech-detection' | 'recognition';
  /** From 0 to 1 within the phase. Only recognition takes long. */
  readonly progress: number;
}

export interface SpeechRequest {
  /** Absolute path. The words come from its first audio track. */
  readonly file: string;
  /** A language code such as `pt` or `pt-BR`. Left out or `auto`, it is detected. */
  readonly language?: string;
  /**
   * Keeps finished parts, so a later call with the same folder does not repeat them, whatever stopped
   * the earlier one. One call at a time may use it. The caller deletes it.
   */
  readonly workDir: string;
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: SpeechProgress) => void;
}

export interface SpeechResult {
  /** In order and without overlaps, in milliseconds of the source. Empty when nobody speaks. */
  readonly words: TranscriptWord[];
  readonly text: string;
  /** The language that was used, or `auto` when nobody speaks. */
  readonly language: string;
  readonly model: string;
  readonly durationMs: number;
}

/** Beyond this, whisper.cpp gains little and other work suffers. */
const MOST_THREADS = 8;
/** 16 kHz mono with 16-bit samples, behind a header of 44 bytes. */
const WAV_BYTES_PER_MS = 32;
const WAV_HEADER_BYTES = 44;

// --vad and -nt are left out on purpose: with either, the times of words after a pause are wrong.
// -nfa is needed: with flash attention, -dtw does nothing and says nothing.
const RECOGNITION_FLAGS = ['-ojf', '-pp', '-nfa', '-ng', '-mc', '0'];

type Tools = { readonly signal: AbortSignal; readonly model: SpeechModel; readonly workDir: string; readonly scratch: string };

/** Rejects with a SpeechError unless the file has sound. */
export async function requireAudio(file: string, signal: AbortSignal): Promise<void> {
  const args = ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'a:0',
    '-show_entries', 'stream=index', '-of', 'csv=p=0', `file:${file}`];
  const streams = await runSpeechTool(ffprobeBin(), args, { signal, failure: 'unreadable_media' });
  if (!streams.trim()) throw new SpeechError('no_audio', 'The file has no audio track. Choose a file with sound.');
}

/** `input` and `output` are the options before each file. Without -bitexact the header names the FFmpeg version. */
async function writeAudio(source: string, input: string[], output: string[], path: string, signal: AbortSignal) {
  await runSpeechTool(ffmpegBin(), ['-v', 'error', '-nostdin', '-y', '-protocol_whitelist', 'file', ...input,
    '-i', `file:${source}`, '-map', '0:a:0', ...output, '-c:a', 'pcm_s16le', '-bitexact', path], { signal });
}

async function readRecognition(path: string): Promise<Recognition | undefined> {
  try {
    return JSON.parse(await readFile(path, 'latin1')) as Recognition;
  } catch {
    return undefined;
  }
}

async function recognise(
  audio: string, batch: Batch, language: string, tools: Tools, onProgress: (progress: number) => void,
): Promise<Recognition> {
  const part = join(tools.scratch, 'part.wav');
  const seconds = (ms: number) => (ms / 1000).toFixed(3);
  const range = ['-ss', seconds(batch.start), '-t', seconds(batch.end - batch.start)];
  await writeAudio(audio, range, [], part, tools.signal);
  // Named after all that decides the result, so a changed source or model never meets old words.
  const name = createHash('sha256')
    .update(JSON.stringify([tools.model.sha256, language, RECOGNITION_FLAGS]))
    .update(await readFile(part))
    .digest('hex');
  const finished = join(tools.workDir, `part-${name}.json`);
  const earlier = await readRecognition(finished);
  if (earlier) return earlier;

  const output = join(tools.scratch, 'part');
  let log = '';
  let reached = 0;
  const run = () => runSpeechTool(whisperCliBin(), [
    '-m', tools.model.path, '-f', part, '-of', output, '-l', language,
    '-t', String(Math.min(MOST_THREADS, ffmpegThreadCount())),
    '-dtw', tools.model.tier.replaceAll('-', '.'), ...RECOGNITION_FLAGS,
  ], {
    signal: tools.signal,
    onStderr: (tail) => {
      log = tail;
      const percent = Array.from(tail.matchAll(/progress =\s*(\d+)%/g)).at(-1)?.[1];
      reached = Math.max(reached, Number(percent ?? 0) / 100);
      onProgress(reached);
    },
  });
  try {
    await run();
  } catch (error) {
    // whisper.cpp aborts when about a tenth of a second remains after its last full window. The same
    // audio always fails, and some silence behind it makes that window longer.
    if (!log.includes('WHISPER_ASSERT')) throw error;
    await writeAudio(audio, range, ['-af', 'apad=pad_dur=0.5'], part, tools.signal);
    await run();
  }
  const recognition = await readRecognition(`${output}.json`);
  if (!recognition) {
    // whisper-cli reports success after refusing a language.
    if (log.includes('unknown language')) {
      throw new SpeechError('unknown_language',
        `The recogniser does not know the language "${language}". Use a code such as en, pt or zh, or auto.`);
    }
    throw new SpeechError('recognition_failed', 'The recogniser wrote no result. Check the free disk space on the server, then try again.');
  }
  await rename(`${output}.json`, finished);
  return recognition;
}

/**
 * Rejects with a SpeechError, or with the signal's reason after an abort. No tool outlives the call.
 */
export async function transcribeFile(request: SpeechRequest): Promise<SpeechResult> {
  const { file, workDir, signal, onProgress } = request;
  signal.throwIfAborted();
  const model = await installedSpeechModel();
  if (!model) {
    throw new SpeechError('model_missing', 'The speech model is not installed. Run occ doctor on the server to see how to install it.');
  }
  await requireAudio(file, signal);
  await mkdir(workDir, { recursive: true });
  for (const name of await readdir(workDir)) {
    if (name.startsWith('scratch-')) await rm(join(workDir, name), { recursive: true, force: true });
  }
  const scratch = await mkdtemp(join(workDir, 'scratch-'));
  try {
    onProgress?.({ phase: 'audio', progress: 0 });
    const audio = join(scratch, 'audio.wav');
    // first_pts keeps the silence before a track that starts late; async fills gaps inside it.
    await writeAudio(file, [], ['-ac', '1', '-af', 'aresample=16000:async=1:first_pts=0'], audio, signal);
    const durationMs = Math.round(((await stat(audio)).size - WAV_HEADER_BYTES) / WAV_BYTES_PER_MS);

    onProgress?.({ phase: 'speech-detection', progress: 0 });
    const spans = parseVadSpans(await runSpeechTool(whisperVadBin(), ['-f', audio, '-vm', sileroVadBin(), '-np'], { signal }));

    // The longest part decides the language for all: a part of one word is easily mistaken.
    const batches = planBatches(spans).sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const total = batches.reduce((sum, batch) => sum + batch.end - batch.start, 0);
    let language = whisperLanguage(request.language);
    let done = 0;
    const words: TranscriptWord[] = [];
    for (const batch of batches) {
      const length = batch.end - batch.start;
      const report = (progress: number) => onProgress?.({ phase: 'recognition', progress: (done + length * progress) / total });
      report(0);
      const recognition = await recognise(audio, batch, language, { signal, model, workDir, scratch }, report);
      language = recognition.result.language;
      words.push(...alignWords(recognition, batch.spans, batch.start));
      done += length;
      report(0);
    }
    words.sort((a, b) => a.start - b.start);
    return { words, text: joinTranscriptWords(words), language, model: model.tier, durationMs };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
