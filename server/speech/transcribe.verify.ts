// The recogniser with stand-ins for the two whisper.cpp programs and a real FFmpeg.
// docker/speech-smoke.mjs runs the real ones.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asrModelEntry } from '../../shared/asr-models.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { installedSpeechModel } from './model.ts';
import { runSpeechTool } from './process.ts';
import { SpeechError, transcribeFile, type SpeechProgress, type SpeechRequest } from './transcribe.ts';

if (process.platform === 'win32') {
  console.log('speech recogniser: skipped, the stand-ins need a system that runs scripts by their first line');
  process.exit(0);
}

const tools = join(TEST_ROOT, 'tools');
const calls = join(TEST_ROOT, 'calls.jsonl');
const models = join(TEST_ROOT, 'models');
const JFK = join(import.meta.dirname, 'fixtures/jfk.wav');
mkdirSync(tools);
mkdirSync(join(models, 'ggml'), { recursive: true });

/** Its text names the length of the audio, so a result shows which part it came from. */
const whisper = `#!${process.execPath}
const { appendFileSync, statSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const ms = Math.round((statSync(value('-f')).size - 44) / 32);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, ms, pid: process.pid }) + '\\n');
const mode = process.env.FAKE_WHISPER ?? '';
if (mode === 'language') { console.error("error: unknown language 'xx'\\n" + 'usage '.repeat(2000)); process.exit(0); }
if (mode === 'crash') { console.error('out of luck'); process.exit(3); }
if (mode === 'killed') process.kill(process.pid, 'SIGKILL');
console.error('whisper_print_progress_callback: progress =  50%');
if (mode === 'assert' || (mode === 'assert-short' && ms === 1400)) {
  console.error('whisper_print_progress_callback: progress =  99%');
  console.error('WHISPER_ASSERT: whisper.cpp:8957: filter_width < a->ne[2]');
  process.kill(process.pid, 'SIGABRT');
}
if (mode === 'hang' || (mode === 'hang-short' && ms < 1500)) return void setInterval(() => {}, 1000);
writeFileSync(value('-of') + '.json', JSON.stringify({ result: { language: value('-l') === 'auto' ? 'en' : value('-l') },
  transcription: [{ text: ' part ' + ms, tokens: [
    { text: ' part', offsets: { from: 200 }, t_dtw: 40 }, { text: ' ' + ms, offsets: { from: 600 }, t_dtw: 80 }] }] }));
`;
const detector = `#!${process.execPath}
const spans = JSON.parse(process.env.FAKE_SPANS);
console.log('Detected ' + spans.length + ' speech segments:');
spans.forEach(([start, end], index) => console.log('Speech segment ' + index + ': start = ' + start / 10 + ', end = ' + end / 10));
`;
writeFileSync(join(tools, 'whisper-cli'), whisper, { mode: 0o755 });
writeFileSync(join(tools, 'whisper-vad-speech-segments'), detector, { mode: 0o755 });
process.env.OPENCHATCUT_WHISPER_CLI = join(tools, 'whisper-cli');

interface Call { readonly args: string[]; readonly ms: number; readonly pid: number }
const takeCalls = (): Call[] => {
  const lines = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [];
  rmSync(calls, { force: true });
  return lines.map((line) => JSON.parse(line) as Call);
};
let folders = 0;
const newFolder = () => join(TEST_ROOT, `work-${folders += 1}`);
const transcribe = (request: Partial<SpeechRequest> = {}) =>
  transcribeFile({ file: JFK, workDir: newFolder(), signal: new AbortController().signal, ...request });
const fails = (work: Promise<unknown>, code: SpeechError['code'], message: RegExp) => assert.rejects(work, (error) => {
  assert.ok(error instanceof SpeechError, String(error));
  assert.equal(error.code, code, error.message);
  assert.match(error.message, message);
  return true;
});

// 1. The model: only a complete one counts, and an unknown tier is no model.
process.env.OPENCHATCUT_ASR_MODEL_DIR = models;
process.env.OPENCHATCUT_ASR_MODEL = 'tiny';
process.env.FAKE_SPANS = '[]';
await fails(transcribe(), 'model_missing', /occ doctor/);
const tiny = asrModelEntry('tiny')!.ggmlFile!;
const modelPath = join(models, 'ggml', tiny.fileName);
writeFileSync(modelPath, Buffer.alloc(tiny.sizeBytes));
assert.equal(await installedSpeechModel(), null, 'a file with the right size and other content is refused');
// The stand-ins never read a model, so the pinned digest of the catalog is all that has to change.
const { createHash } = await import('node:crypto');
Object.assign(tiny, { sha256: createHash('sha256').update(readFileSync(modelPath)).digest('hex') });
assert.equal((await installedSpeechModel())?.path, modelPath);
process.env.OPENCHATCUT_ASR_MODEL = 'huge';
assert.equal(await installedSpeechModel(), null);
process.env.OPENCHATCUT_ASR_MODEL = 'tiny';

// 2. Nobody speaks: an answer, not an error, and the slow program does not run.
assert.deepEqual(await transcribe(), { words: [], text: '', language: 'auto', model: 'tiny', durationMs: 11_000 });
assert.deepEqual(takeCalls(), []);

// 3. Two parts with a long silence between them. The longer one runs first and decides the
// language, the words come back in the order of the source.
const source = join(TEST_ROOT, 'late.mkv');
execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=32x32:r=5:d=20',
  '-itsoffset', '2', '-i', JFK, '-map', '0:v', '-map', '1:a', '-c:a', 'flac', source]);
process.env.FAKE_SPANS = '[[300,1300],[11500,12900]]';
const workDir = newFolder();
const progress: SpeechProgress[] = [];
const result = await transcribe({ file: source, workDir, onProgress: (step) => progress.push(step) });
assert.equal(result.durationMs, 13_000, 'silence before a late audio track counts');
assert.deepEqual(result.words.map(({ text, start }) => [text, start]), [['part', 300], ['1400', 760], ['part', 11_500], ['1700', 11_960]]);
assert.equal(result.text, 'part 1400 part 1700');
assert.equal(result.language, 'en');
const [long, short] = takeCalls();
assert.deepEqual([long!.ms, short!.ms], [1_700, 1_400]);
const option = (call: Call | undefined, name: string) => call!.args[call!.args.indexOf(name) + 1];
assert.deepEqual([option(long, '-l'), option(short, '-l')], ['auto', 'en']);
assert.equal(option(long, '-dtw'), 'tiny');
assert.ok(long!.args.includes('-nfa'), 'without this flag there is no alignment');
for (const flag of ['--vad', '-nt']) assert.ok(!long!.args.includes(flag), `${flag} makes the times wrong`);
assert.deepEqual([...new Set(progress.map(({ phase }) => phase))], ['audio', 'speech-detection', 'recognition']);
const recognised = progress.filter(({ phase }) => phase === 'recognition').map((step) => step.progress);
assert.deepEqual(recognised, recognised.toSorted((a, b) => a - b), 'progress never goes back');
assert.ok(recognised.some((value) => value > 0 && value < 0.5) && recognised.at(-1) === 1);

// 4. A second call repeats nothing. Another language or other audio does not get the old words.
assert.deepEqual(await transcribe({ file: source, workDir }), result);
assert.deepEqual(takeCalls(), []);
assert.equal((await transcribe({ file: source, workDir, language: 'pt-BR' })).language, 'pt');
assert.deepEqual(takeCalls().map((call) => option(call, '-l')), ['pt', 'pt']);
process.env.FAKE_SPANS = '[[300,1300]]';
await transcribe({ workDir });
process.env.FAKE_SPANS = '[[300,1300],[11500,12900]]';
assert.equal(takeCalls().length, 1, 'the part that has sound in the other file is recognised anew');

// whisper.cpp aborts on audio of an unlucky length. Silence behind it helps, and moves no word.
process.env.FAKE_WHISPER = 'assert-short';
const steps: number[] = [];
const padded = await transcribe({ file: source, onProgress: ({ phase, progress: step }) => { if (phase === 'recognition') steps.push(step); } });
assert.deepEqual(padded.words.map(({ start }) => start), result.words.map(({ start }) => start));
assert.deepEqual(takeCalls().map(({ ms }) => ms), [1_700, 1_400, 1_900]);
assert.deepEqual(steps, steps.toSorted((a, b) => a - b), 'nor does the second try set the progress back');
process.env.FAKE_WHISPER = 'assert';
await fails(transcribe(), 'recognition_failed', /whisper-cli failed \(SIGABRT\): .*filter_width/s);
assert.equal(takeCalls().length, 2, 'one more try, not more');

// 5. Cancelled: the program and its unfinished files are gone, a finished part stays.
const running = (pid: number) => {
  try { return process.kill(pid, 0); } catch { return false; }
};
process.env.FAKE_WHISPER = 'hang';
const interrupted = newFolder();
const cancel = new AbortController();
const reason = new Error('the caller changed its mind');
await assert.rejects(transcribe({
  file: source, workDir: interrupted, signal: cancel.signal,
  onProgress: (step) => { if (step.phase === 'recognition' && step.progress > 0) cancel.abort(reason); },
}), reason);
const [stopped] = takeCalls();
assert.ok(!running(stopped!.pid), 'the program is gone when the call returns');
assert.deepEqual(readdirSync(interrupted), []);

process.env.FAKE_WHISPER = 'hang-short';
const second = new AbortController();
await assert.rejects(transcribe({
  file: source, workDir: interrupted, signal: second.signal,
  onProgress: (step) => { if (step.progress > 0.7) second.abort(); },
}), { name: 'AbortError' });
takeCalls();
delete process.env.FAKE_WHISPER;
assert.deepEqual((await transcribe({ file: source, workDir: interrupted })).words, result.words);
assert.deepEqual(takeCalls().map(({ ms }) => ms), [1_400], 'only the part that was cut off runs again');
await assert.rejects(transcribe({ signal: AbortSignal.abort() }), { name: 'AbortError' });

// 6. Each failure has a code and says what to do. A killed worker leaves a scratch folder behind.
process.env.FAKE_WHISPER = 'language';
await fails(transcribe({ language: 'xx' }), 'unknown_language', /"xx".*auto/);
process.env.FAKE_WHISPER = 'crash';
await fails(transcribe(), 'recognition_failed', /whisper-cli failed \(3\): out of luck/);
process.env.FAKE_WHISPER = 'killed';
const crashed = newFolder();
mkdirSync(join(crashed, 'scratch-old'), { recursive: true });
await fails(transcribe({ workDir: crashed }), 'recognition_failed', /SIGKILL.*memory/);
assert.deepEqual(readdirSync(crashed), []);
delete process.env.FAKE_WHISPER;
const silent = join(TEST_ROOT, 'silent.mkv');
execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=32x32:r=5:d=1', silent]);
await fails(transcribe({ file: silent }), 'no_audio', /no audio track/);
await fails(transcribe({ file: join(models, 'ggml', tiny.fileName) }), 'unreadable_media', /ffprobe failed/);
const signal = new AbortController().signal;
await fails(runSpeechTool(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { signal, stallMs: 100 }), 'timeout', /no progress/);
await runSpeechTool(process.execPath, ['-e', 'let n = 0; const t = setInterval(() => { console.log(n); if (++n > 12) clearInterval(t); }, 250)'],
  { signal, stallMs: 2_000 });
rmSync(join(tools, 'whisper-vad-speech-segments'));
await fails(transcribe(), 'recognition_failed', /did not start \(ENOENT\)/);

console.log('speech recogniser: parts, resuming, cancelling, languages and failures hold');
