// Speech recognition for verifies: everything is real except whisper.cpp and its model. Services and
// workers started from here use the same stand-ins.
import { TEST_ROOT } from './test-library.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { asrModelEntry } from '../../shared/asr-models.ts';

const folder = join(TEST_ROOT, 'speech');
const { fileName } = asrModelEntry('tiny')!.ggmlFile!;
const MODEL = 'no real model';
mkdirSync(join(folder, 'ggml'), { recursive: true });
writeFileSync(join(folder, 'ggml', fileName), MODEL);
for (const program of ['whisper-cli', 'whisper-vad-speech-segments']) {
  const words = [process.execPath, join(import.meta.dirname, 'test-recogniser.ts'), program, folder].map((word) => `'${word}'`);
  writeFileSync(join(folder, program), `#!/bin/sh\nexec ${words.join(' ')} "$@"\n`, { mode: 0o755 });
}
process.env.OPENCHATCUT_WHISPER_CLI = join(folder, 'whisper-cli');
process.env.OPENCHATCUT_ASR_MODEL_DIR = folder;
process.env.OPENCHATCUT_ASR_MODEL = 'tiny';

/** For --import: puts the stand-in for the model into the catalog, which pins the checksum of each. */
export const SPEECH_PRELOAD = pathToFileURL(join(folder, 'preload.mjs')).href;
writeFileSync(join(folder, 'preload.mjs'), `
  import { asrModelEntry } from ${JSON.stringify(import.meta.resolve('../../shared/asr-models.ts'))};
  Object.assign(asrModelEntry('tiny').ggmlFile, ${JSON.stringify({
    sizeBytes: MODEL.length, sha256: createHash('sha256').update(MODEL).digest('hex'),
  })});
`);
await import(SPEECH_PRELOAD);
process.execArgv.push('--import', SPEECH_PRELOAD); // Workers inherit it.

/** What was recognised so far: the words of each run, and its process. */
export function recogniserRuns(): Array<{ readonly pid: number; readonly words: string }> {
  const file = join(folder, 'runs');
  return (existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n') : []).map((line) => {
    const [pid, ...words] = line.split(' ');
    return { pid: Number(pid), words: words.join(' ') };
  });
}

/** From now on, recognising sound with this word takes until the returned function is called. */
export function holdRecogniser(word: string): () => void {
  const file = join(folder, 'hold');
  writeFileSync(`${file}.new`, word);
  renameSync(`${file}.new`, file);
  return () => rmSync(file, { force: true });
}
