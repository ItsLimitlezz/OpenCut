// Somebody with a handheld edits a project on their server: a real `occ serve`, the built page and a browser for
// each of two people. One has only a controller, the other only fingers. Both upload a clip through the picker of
// the system, cut it, lose the network once, export in the background, download the result and log out.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '@remotion/renderer';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { handheldPage, type HandheldPage } from '../../src/handheld/handheldApp.verify-support.ts';
import { type Hands, padHands, touchHands } from '../../src/handheld/hands.verify-support.ts';
import { until } from '../../src/hosted/testBrowser.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { probeMediaFile } from '../plugins/probe-media.ts';
import { openAccounts } from './accounts.ts';
import { putVideo } from './media-test.ts';
import { startWebService } from './test-service.ts';

const PASSWORD = 'a long enough password';
/** Enough of the upload has to be on its way to be seen. */
const SLOW_BYTES_PER_SECOND = 400_000;
const PATIENT_SECONDS = 90;

const { origin, launcher, stop } = await startWebService();
const accounts = openAccounts();
const addPerson = async (login: string, isAdmin = false) => {
  await accounts.acceptInvitation(accounts.addUser({ login, isAdmin }).code, PASSWORD);
};
await addPerson('admin', true); // The first one has to be an admin.
const video = putVideo('harbour.mp4', { seconds: 2 });

const clips = ({ timelines }: ProjectDoc) => timelines[0]!.items.filter(({ kind }) => kind === 'video').length;
const NOTE = `document.querySelector('.hh-stage .cc-hosted-note')`;

async function edit(login: string, input: 'pad' | 'touch'): Promise<void> {
  const downloads = join(TEST_ROOT, `downloads-${login}`);
  mkdirSync(downloads);
  await addPerson(login);
  const browser = await openBrowser('chrome', { browserExecutable: launcher, chromiumOptions: { gl: 'swangle' }, logLevel: 'error' });
  const newWindow = async (): Promise<HandheldPage> => {
    const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
    const window = await handheldPage(page, origin, { pad: input === 'pad' });
    await (input === 'pad' ? window.resize(1920, 1080) : window.resize(1280, 800));
    return window;
  };
  const handsOf = (window: HandheldPage): Hands => (input === 'pad' ? padHands(window) : touchHands(window));
  const app = await newWindow();
  const hands = handsOf(app);
  const { run } = app;
  const shows = (source: string, what: string) => app.until(source, what, PATIENT_SECONDS);
  const setNetwork = (offline: boolean, uploadThroughput = -1) => (
    app.cdp.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput }));
  const step = (done: string) => console.log(`  ${input}: ${done}`);

  try {
    await app.cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    // The login page belongs to the browser's own keyboard.
    await app.open('/login');
    await shows(`document.querySelector('#login')`, 'the login page');
    await run(`document.querySelector('#login').value = '${login}', document.querySelector('#password').value = '${PASSWORD}', document.querySelector('form').requestSubmit()`);
    await shows(`document.querySelector('.cc-window-titlebar')`, 'the project list');
    await app.open('/?ui=handheld');
    await hands.choose('New Project');
    await shows(`document.querySelector('.hh-timeline')`, 'the editor');
    const name = await run<string>(`document.querySelector('.hh-title').innerText`);
    await hands.choose('Back to projects', '.hh-topbar');
    await shows(`!document.querySelector('.hh-timeline')`, 'the project list');
    await hands.choose(name, 'main');
    await shows(`document.querySelector('.hh-timeline')`, 'the project');
    const projectId = await run<string>(`location.hash.split('/').pop()`);
    const saved = (count: number) => until(
      async () => clips((await loadOfflineStoredProject(projectId))!.doc) === count,
      () => `The server does not have ${count} clips.`, PATIENT_SECONDS);
    assert.equal(await run(`!!document.querySelector('[data-hh-tab=agent]')`), false, 'no agent for somebody without the role');

    // The files are here, not on the server, so the picker of the system asks for them.
    await setNetwork(false, SLOW_BYTES_PER_SECOND);
    const answer = await app.answerPicker([video]);
    if (input === 'pad') {
      await hands.choose('Drop media here');
      await answer();
      await shows(`/\\d%/.test(document.querySelector('.hh-stage .cc-hosted-uploads')?.innerText)`, 'the progress above the picture');
      await setNetwork(false);
    } else {
      await hands.choose('Media', '.hh-topbar');
      await hands.choose('Upload media', '.hh-sheet-head');
      await answer();
      await shows(`/\\d%/.test(document.querySelector('.hh-sheet .cc-hosted-uploads')?.innerText)`, 'the progress in the panel');
      await setNetwork(false);
      await shows(`!document.querySelector('.cc-hosted-uploads')`, 'the end of the upload');
      await hands.choose('Manage harbour.mp4');
      await hands.choose('Add harbour.mp4 to timeline');
      await hands.back();
    }
    assert.equal(await run(`!!document.querySelector('.hh-files')`), false, 'nobody browses the folders of the server');
    await shows(`document.querySelector('[data-timeline-clip]')`, 'the clip');
    await saved(1);
    step('uploaded');

    await hands.jogTo(1);
    await setNetwork(true);
    await hands.split();
    await shows(`${NOTE}?.innerText.includes('kept in this browser')`, 'the note about the connection');
    assert.equal(clips((await loadOfflineStoredProject(projectId))!.doc), 1);
    if (input === 'touch') {
      await hands.choose('Menu', '.hh-topbar');
      await hands.choose('Log out', '.hh-sheet-menu');
      await hands.choose('OK', '.hh-dialog');
      await shows(`document.body.innerText.includes('The project is still unsaved')`, 'why it stays');
      await app.shoot(process.env.HH_SHOTS, 'hosted-unsaved');
    }
    await setNetwork(false);
    await saved(2);
    await shows(`!${NOTE}`, 'the end of the note');
    step('cut without a network, and saved');

    if (input === 'pad') {
      // The same person in another window, and back again. The note is within reach of the controller.
      const other = await newWindow();
      await other.open(`/?ui=handheld#/editor/${projectId}`);
      await handsOf(other).choose('Take over', '.hh-stage');
      await shows(`${NOTE}?.innerText.includes('another window')`, 'the note about the other window');
      assert.equal(await run(`document.querySelector('.hh-tool').disabled`), true, 'whoever only looks cannot split');
      await hands.choose('Take over', '.hh-stage');
      await shows(`!${NOTE} && !document.querySelector('.hh-tool').disabled`, 'the project in its hands again');
      await other.open('/login');
      step('taken over');
    }

    await hands.choose('Export', '.hh-topbar');
    await hands.choose('480p', '.cc-export-panel');
    await hands.choose('Export video', '.cc-export-panel');
    await shows(`document.querySelector('.hh-export').innerText.includes('1')`, 'the running export');
    await (input === 'pad' ? app.press('b') : hands.choose('Close', '.cc-export-panel'));
    await shows(`!document.querySelector('.cc-export-panel')`, 'the editor while the export goes on');
    await app.until(`document.querySelector('.hh-export').innerText === 'Export'`, 'the end of the export', 300);
    await shows(`document.body.innerText.includes('The download has started')`, 'the news about it');
    const file = join(downloads, `${name}.mp4`);
    /** What arrived, which makes room for the next. */
    const take = async () => {
      await until(() => existsSync(file), () => `Downloaded: ${readdirSync(downloads).join()}`);
      assert.match(((await probeMediaFile(file)) as { format: { duration: string } }).format.duration, /^2/);
      rmSync(file);
    };
    await take();

    await hands.choose('Menu', '.hh-topbar');
    await hands.choose('Export History', '.hh-sheet-menu');
    await hands.choose('Download', '[role=dialog]');
    await take();
    await hands.leaveMenu();
    await shows(`!document.querySelector('[role=dialog]')`, 'the menu under the list');
    step('exported in the background and downloaded');

    await hands.choose('Log out', '.hh-sheet-menu');
    // The page may leave before it has answered the press.
    await hands.choose('OK', '.hh-dialog').catch((error: Error) => assert.match(error.message, /navigation/));
    await shows(`location.pathname === '/login'`, 'the login page');
    step('logged out');
  } catch (error) {
    await app.shoot(process.env.HH_SHOTS, `failed-hosted-${input}`);
    throw error;
  } finally {
    await browser.close({ silent: true });
  }
}

await Promise.all([edit('ana', 'pad'), edit('vera', 'touch')]);
accounts.close();
await stop();
console.log('handheld.browser.verify: a project on a server is edited with only the controller, and with only touch');
process.exit();
