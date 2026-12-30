// Somebody records the screen, the camera and the voice in a project on their server: a real `occ serve` and the built
// page. The connection is lost before the recording ends, and nothing of it is.
import '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '@remotion/renderer';
import { handheldPage } from '../../src/handheld/handheldApp.verify-support.ts';
import { touchHands } from '../../src/handheld/hands.verify-support.ts';
import { until } from '../../src/hosted/testBrowser.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { TEST_ROOT } from '../headless/test-library.ts';
import { openAccounts } from './accounts.ts';
import { startWebService } from './test-service.ts';

const PASSWORD = 'a long enough password';
const PATIENT_SECONDS = 90;
const FLAGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--auto-select-tab-capture-source-by-title=CTD Edit Studio'];

const { origin, launcher, stop } = await startWebService();
const accounts = openAccounts();
for (const [login, isAdmin] of [['admin', true], ['ana', false]] as const) {
  await accounts.acceptInvitation(accounts.addUser({ login, isAdmin }).code, PASSWORD);
}
accounts.close();
const withDevices = join(TEST_ROOT, 'browser-with-devices.sh');
writeFileSync(withDevices, `#!/bin/sh\nexec '${launcher}' ${FLAGS.map((flag) => `'${flag}'`).join(' ')} "$@"\n`, { mode: 0o755 });

const browser = await openBrowser('chrome', { browserExecutable: withDevices, chromiumOptions: { gl: 'swangle' }, logLevel: 'error' });
const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
const app = await handheldPage(page, origin);
const { run } = app;
const hands = touchHands(app);
const shows = (source: string, what: string) => app.until(source, what, PATIENT_SECONDS);
const setNetwork = (offline: boolean) => app.cdp.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
try {
  await app.resize(1440, 900);
  await app.open('/login');
  await shows(`document.querySelector('#login')`, 'the login page');
  await run(`document.querySelector('#login').value = 'ana', document.querySelector('#password').value = '${PASSWORD}', document.querySelector('form').requestSubmit()`);
  await shows(`document.querySelector('.cc-window-titlebar')`, 'the project list');
  await app.open('/?ui=desktop');
  await hands.choose('New Project');
  await shows(`document.querySelector('.cc-timeline-toolbar')`, 'the editor');
  const projectId = await run<string>(`location.hash.split('/').pop()`);
  const items = async () => (await loadOfflineStoredProject(projectId))?.doc.timelines[0]!.items ?? [];

  await hands.choose('Record the screen, camera or voice', '.cc-timeline-toolbar');
  for (const source of ['Screen', 'Camera']) await hands.choose(source, '.cc-record-sources');
  await shows(`document.querySelector('.cc-record-dialog video')?.videoWidth > 0`, 'the camera');
  await hands.choose('Start recording', '.cc-record-dialog');
  await shows(`document.querySelector('.cc-record-bar time')?.textContent >= '00:02'`, 'two seconds of recording');
  await setNetwork(true);
  await hands.choose('Done', '.cc-record-bar');
  await shows(`document.querySelector('.cc-record-card')`, 'the recording that waits');
  await app.shoot(process.env.SHOTS, 'server-1-offline');
  assert.equal((await items()).length, 0);

  await setNetwork(false);
  // Either it goes on by itself, or it says that it did not arrive and waits for a second try.
  await shows(`!document.querySelector('.cc-record-card progress')`, 'the end of the upload');
  if (await run(`!!document.querySelector('.cc-record-card')`)) await hands.choose('Retry', '.cc-record-card');
  await until(async () => (await items()).length === 2, () => 'The server does not have both clips.', PATIENT_SECONDS);
  await shows(`!document.querySelector('.cc-record-card')`, 'the end of the card');
  await app.shoot(process.env.SHOTS, 'server-2-in-the-timeline');
  const [screen, camera] = await items();
  assert.deepEqual([screen!.kind, camera!.kind, screen!.durationInFrames], ['video', 'video', camera!.durationInFrames]);
  for (const { src } of [screen!, camera!]) {
    const seconds = await run<number>(`new Promise((resolve, reject) => {
      const video = Object.assign(document.createElement('video'), { src: ${JSON.stringify(src)}, onloadedmetadata: () => resolve(video.duration), onerror: () => reject(new Error('unreadable: ' + video.src + ' ' + video.error?.message)) });
    })`);
    assert.ok(seconds >= 1.9 && seconds < 60, `the file on the server is complete: ${seconds} s`);
  }
  const left = await run<number>(`new Promise((resolve) => { indexedDB.open('openchatcut-recordings').onsuccess = ({ target }) => {
    target.result.transaction('chunks').objectStore('chunks').count().onsuccess = ({ target: { result } }) => resolve(result);
  }; })`);
  assert.equal(left, 0, 'the browser keeps no copy of what the project has');
} catch (error) {
  await app.shoot(process.env.SHOTS, 'server-failed').catch(() => undefined);
  throw error;
} finally {
  await browser.close({ silent: true });
}
await stop();
console.log('recording.browser.verify: a recording gets to the server, also after the connection was lost');
