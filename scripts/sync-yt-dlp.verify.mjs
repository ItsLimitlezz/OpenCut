// The server image trusts the program that this script installs, so nothing but the pinned bytes may land there.
// node scripts/sync-yt-dlp.verify.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { YT_DLP_ASSETS, YT_DLP_VERSION } from '../shared/yt-dlp-release.ts';
import { installYtDlp } from './sync-yt-dlp.mjs';

const folder = await mkdtemp(join(tmpdir(), 'yt-dlp-'));
try {
  const program = Buffer.from('the pinned program');
  const asset = { name: 'yt-dlp_test', bytes: program.length, sha256: createHash('sha256').update(program).digest('hex') };
  const path = join(folder, 'bin', 'yt-dlp');
  const urls = [];
  const serve = (bytes) => async (url) => {
    urls.push(url);
    return bytes;
  };
  await assert.rejects(installYtDlp(path, serve(Buffer.from('the pinned pr0gram')), asset), /refusing yt-dlp_test: archive sha256/);
  assert.deepEqual(await readdir(folder), [], 'refused bytes are not written');
  await installYtDlp(path, serve(program), asset);
  assert.deepEqual(await readFile(path), program);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o111, 0o111, 'it can be started');
  assert.equal(urls.at(-1), `https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp_test`);
  urls.length = 0;
  await installYtDlp(path, serve(program), asset);
  assert.deepEqual(urls, [], 'an installed one is not downloaded again');

  // The image is built for both, and the desktop app runs on all of them.
  for (const computer of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-x64']) {
    assert.match(YT_DLP_ASSETS[computer].sha256, /^[\da-f]{64}$/, computer);
  }
  console.log('sync-yt-dlp: only the pinned program is installed');
} finally {
  await rm(folder, { recursive: true, force: true });
}
