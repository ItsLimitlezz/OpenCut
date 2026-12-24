// Download a whisper.cpp model for transcription on a server, which never downloads one itself.
//
//   node scripts/sync-asr-model.mjs <tiny|base|small|medium|large-v3-turbo> <folder>
//
// OPENCHATCUT_ASR_MODEL_DIR=<folder> makes the server use it. The editor's own model folder,
// ~/.openchatcut/asr-models, works without that variable.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GGML_SOURCE_MODEL_ID, ggmlCachePath } from '../shared/asr-ggml-cache.ts';
import { ASR_MODELS, asrModelEntry } from '../shared/asr-models.ts';
import { archiveProblem, fetchArchive } from './sync-whisper-cli.mjs';

/** Installs the catalog's `file` unless it is there. Returns its path. */
export async function installModel(file, folder, download = fetchArchive) {
  const path = ggmlCachePath(folder, file.fileName);
  const problem = (bytes) => archiveProblem(bytes, { archiveBytes: file.sizeBytes, archiveSha256: file.sha256 });
  const installed = await readFile(path).catch(() => null);
  if (installed && !problem(installed)) return path;
  const url = `https://huggingface.co/${GGML_SOURCE_MODEL_ID}/resolve/${file.revision}/${file.fileName}`;
  const bytes = await download(url);
  const refused = problem(bytes);
  if (refused) throw new Error(`refusing ${file.fileName}: ${refused}`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, bytes);
  await rename(`${path}.part`, path);
  return path;
}

async function main([tier, folder]) {
  const file = asrModelEntry(tier)?.ggmlFile;
  if (!file || !folder) {
    throw new Error(`usage: node scripts/sync-asr-model.mjs <${ASR_MODELS.map(({ id }) => id).join('|')}> <folder>`);
  }
  console.log(`[asr-model] ${tier} ready at ${await installModel(file, folder)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[asr-model] ${error.message}`);
    process.exitCode = 1;
  });
}
