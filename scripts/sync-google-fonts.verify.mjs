// The renderer trusts the fonts that this script installs, so nothing but the pinned bytes may land there.
// node scripts/sync-google-fonts.verify.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFonts } from './sync-google-fonts.mjs';

const folder = await mkdtemp(join(tmpdir(), 'google-fonts-'));
try {
  const files = { 'test/v1/a.woff2': 'the letter a', 'test/v1/b.woff2': 'the letter b', 'test/v1/c.woff2': 'the letter c' };
  const sums = Object.entries(files)
    .map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`).join('');
  const urls = [];
  const google = async (url) => {
    urls.push(url);
    return Buffer.from(files[url.slice('https://fonts.gstatic.com/s/'.length)]);
  };

  const changed = async (url) => (url.endsWith('b.woff2') ? Buffer.from('another b') : google(url));
  await assert.rejects(installFonts(sums, folder, changed), /refusing test\/v1\/b\.woff2: its sha256 is/);
  assert(!existsSync(join(folder, 'test/v1/b.woff2')), 'refused bytes are not written');
  assert(!existsSync(join(folder, 'SHA256SUMS')), 'the renderer does not use half of the fonts');
  // A download that goes on after the refusal would get in the way of the next attempt.
  assert.deepEqual(urls, ['https://fonts.gstatic.com/s/test/v1/a.woff2'], 'nothing is downloaded after a refusal');

  await installFonts(sums, folder, google);
  assert.equal(await readFile(join(folder, 'SHA256SUMS'), 'utf8'), sums);
  assert.deepEqual((await readdir(join(folder, 'test/v1'))).sort(), ['a.woff2', 'b.woff2', 'c.woff2']);

  urls.length = 0;
  await writeFile(join(folder, 'test/v1/a.woff2'), 'damaged');
  await installFonts(sums, folder, google);
  assert.deepEqual(urls, ['https://fonts.gstatic.com/s/test/v1/a.woff2'], 'only the damaged one is downloaded again');
  assert.equal(await readFile(join(folder, 'test/v1/a.woff2'), 'utf8'), files['test/v1/a.woff2']);
  console.log('sync-google-fonts: only the pinned fonts are installed');
} finally {
  await rm(folder, { recursive: true, force: true });
}
