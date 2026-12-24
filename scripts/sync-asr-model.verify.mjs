// A server trusts the model that this script installs, so nothing but the pinned bytes may land there.
// node scripts/sync-asr-model.verify.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installModel } from './sync-asr-model.mjs';

const folder = await mkdtemp(join(tmpdir(), 'asr-model-'));
try {
  const model = Buffer.from('the pinned model');
  const file = {
    fileName: 'ggml-test.bin', revision: 'abc123', sizeBytes: model.length,
    sha256: createHash('sha256').update(model).digest('hex'),
  };
  const urls = [];
  const serve = (bytes) => async (url) => {
    urls.push(url);
    return bytes;
  };

  await assert.rejects(installModel(file, folder, serve(Buffer.from('the pinned m0del'))), /refusing ggml-test\.bin: archive sha256/);
  await assert.rejects(installModel(file, folder, serve(model.subarray(1))), /refusing ggml-test\.bin: archive is 15 bytes/);
  assert.deepEqual(await readdir(folder), [], 'refused bytes are not written');

  const path = await installModel(file, folder, serve(model));
  assert.equal(path, join(folder, 'ggml', 'ggml-test.bin'), 'where the server looks');
  assert.deepEqual(await readFile(path), model);
  assert.deepEqual(await readdir(join(folder, 'ggml')), ['ggml-test.bin']);
  assert.equal(urls.at(-1), 'https://huggingface.co/ggerganov/whisper.cpp/resolve/abc123/ggml-test.bin');

  urls.length = 0;
  await installModel(file, folder, serve(model));
  assert.deepEqual(urls, [], 'an installed model is not downloaded again');
  await writeFile(path, 'damaged');
  await installModel(file, folder, serve(model));
  assert.deepEqual(await readFile(path), model, 'a damaged one is replaced');
  console.log('sync-asr-model: only the pinned model is installed');
} finally {
  await rm(folder, { recursive: true, force: true });
}
