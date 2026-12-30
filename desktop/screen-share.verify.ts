// Recording the screen, the camera and the microphone in a real Electron, in the window of the app and in that of a
// server. There is no screen here: the list of screens and windows is played, and what gets chosen is the test
// picture of Chromium, which goes the whole way to the page. Skipped where there is no Electron.
import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { build } from 'esbuild';
import { ELECTRON_FLAGS, electronBinary } from './server-window.verify-support.ts';

const electron = electronBinary();
if (!electron) {
  console.log('screen-share.verify: skipped, there is no Electron here');
  process.exit(0);
}

const folder = mkdtempSync(join(tmpdir(), 'occ-screen-share-'));
try {
  const program = join(folder, 'main.mjs');
  await build({ entryPoints: ['desktop/screen-share.verify.entry.ts'], bundle: true, platform: 'node', format: 'esm', external: ['electron'], outfile: program, logLevel: 'error' });
  // The picker as the app gets it, only into this folder.
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
  const command = scripts['desktop:build:share-picker']!.replaceAll('desktop-dist', folder.replaceAll('\\', '/'));
  execSync(command, { env: { ...process.env, PATH: join(process.cwd(), 'node_modules/.bin') + delimiter + process.env.PATH }, stdio: 'pipe' });
  const { status, signal } = spawnSync(electron, [...ELECTRON_FLAGS, '--lang=en-US', '--use-fake-device-for-media-stream', `--user-data-dir=${join(folder, 'profile')}`, program], {
    // Nothing of the person's own settings or library. Without the variables of a desktop, Linux has no portal.
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: folder, USERPROFILE: folder, TMPDIR: folder, TEMP: folder },
    stdio: ['ignore', 'inherit', 'inherit'], timeout: 90_000, killSignal: 'SIGKILL',
  });
  assert.equal(status, 0, `Electron ended with ${status ?? signal}`);
  console.log('screen-share.verify: the choice, the permissions and the refusals in a real Electron passed');
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
