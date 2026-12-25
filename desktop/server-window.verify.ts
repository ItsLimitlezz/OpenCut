// "Connect to a server" in a real Electron, against servers with certificates of their own. Skipped where there is
// no Electron or no openssl.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { AUTHORITY, certificate, ELECTRON_FLAGS, electronBinary, THIS_HOST } from './server-window.verify-support.ts';

const electron = electronBinary();
if (!electron) {
  console.log('server-window.verify: skipped, there is no Electron or no openssl here');
  process.exit(0);
}

const folder = mkdtempSync(join(tmpdir(), 'occ-server-window-'));
try {
  for (const root of ['root', 'root-other']) certificate(folder, root, null, AUTHORITY);
  for (const [name, root] of [['middle', 'root'], ['middle-renewed', 'root'], ['middle-other', 'root-other']] as const) certificate(folder, name, root, AUTHORITY);
  certificate(folder, 'leaf', 'middle', THIS_HOST);
  certificate(folder, 'leaf-renewed', 'middle-renewed', THIS_HOST);
  certificate(folder, 'leaf-other', 'middle-other', THIS_HOST);
  certificate(folder, 'leaf-name', 'middle', 'subjectAltName=DNS:other.test');
  certificate(folder, 'leaf-old', 'middle', THIS_HOST, '20250101000000Z', '20250102000000Z');

  mkdirSync(join(folder, 'downloads'));
  const program = join(folder, 'main.mjs');
  await build({ entryPoints: ['desktop/server-window.verify.entry.ts'], bundle: true, platform: 'node', format: 'esm', external: ['electron'], outfile: program, logLevel: 'error' });
  const { status, signal } = spawnSync(electron, [...ELECTRON_FLAGS, '--use-fake-device-for-media-stream', `--user-data-dir=${join(folder, 'profile')}`, program], {
    // Nothing of the person's own settings or library.
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: folder, USERPROFILE: folder, TMPDIR: folder, TEMP: folder, OCC_VERIFY_FOLDER: folder },
    stdio: ['ignore', 'inherit', 'inherit'], timeout: 120_000,
  });
  assert.equal(status, 0, `Electron ended with ${status ?? signal}`);
  console.log('server-window.verify: trust, isolation, downloads and lost servers in a real Electron passed');
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
