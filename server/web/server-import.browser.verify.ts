// Media from the disks of the server in the real page: a real `occ serve`, an approved folder and a browser. An
// admin imports a folder with the mouse, a file with a controller and one with a finger. A member is not offered
// any of it, only the code for a phone, and the phone lands in the project after its login.
import '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '@remotion/renderer';
import type { MediaAsset, ProjectDoc } from '../../src/editor/types.ts';
import { handheldPage, wait, type HandheldPage } from '../../src/handheld/handheldApp.verify-support.ts';
import { padHands, touchHands } from '../../src/handheld/hands.verify-support.ts';
import { until } from '../../src/hosted/testBrowser.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { uploadDir } from '../media-dir.ts';
import { openAccounts } from './accounts.ts';
import { putVideo } from './media-test.ts';
import { approveForTest } from './test-folders.ts';
import { startWebService } from './test-service.ts';

const PASSWORD = 'a long enough password';
const DIALOG = '[role=dialog]';
const SHOTS = process.env.HH_SHOTS;

const { NAS } = approveForTest({ NAS: 'read' }) as { NAS: string };
mkdirSync(join(NAS, 'trip/day 1'), { recursive: true });
['trip/harbour.mp4', 'trip/day 1/boat.mp4', 'pad.mp4', 'finger.mp4'].forEach((name, index) => {
  renameSync(putVideo(`clip-${index}.mp4`, { size: `${320 + index * 16}x180` }), join(NAS, name));
});

const { origin, launcher, stop } = await startWebService({ canExport: false });
const accounts = openAccounts();
for (const [login, isAdmin] of [['admin', true], ['ana', false]] as const) {
  await accounts.acceptInvitation(accounts.addUser({ login, isAdmin }).code, PASSWORD);
}

async function browserOf(login: string, address: string) {
  const browser = await openBrowser('chrome', { browserExecutable: launcher, chromiumOptions: { gl: 'swangle' }, logLevel: 'error' });
  const open = async (width: number, height: number, path: string, pad = false): Promise<HandheldPage> => {
    const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
    const app = await handheldPage(page, origin, { pad });
    await app.resize(width, height);
    await app.open(path);
    return app;
  };
  const app = await open(1280, 800, address);
  await app.until(`document.querySelector('#login')`, 'the login page');
  await app.run(`document.querySelector('#login').value = '${login}', document.querySelector('#password').value = '${PASSWORD}', document.querySelector('form').requestSubmit()`);
  return { app, open, close: () => browser.close({ silent: true }) };
}

/** With the mouse, in the middle of the button with this name. */
async function click(app: HandheldPage, name: string): Promise<void> {
  const button = `[...document.querySelectorAll('button')].filter((e) => (e.getAttribute('aria-label') ?? (e.title || e.innerText)).trim() === ${JSON.stringify(name)} && e.checkVisibility()).at(-1)`;
  await app.until(`(${button}) && !(${button}).disabled`, `"${name}"`);
  const place = () => app.run<{ x: number; y: number }>(`(() => { const r = (${button})?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : { x: 0, y: 0 }; })()`);
  // What is still loading can move it, such as the box above the projects that offers to connect an AI.
  let { x, y } = await place();
  for (let isStill = false; !isStill;) {
    await wait(200);
    const now = await place();
    isStill = now.x === x && now.y === y && x > 0;
    ({ x, y } = now);
  }
  for (const type of ['mousePressed', 'mouseReleased']) await app.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}
const shows = (app: HandheldPage, text: string) => app.until(`document.body.innerText.includes(${JSON.stringify(text)})`, `"${text}"`, 60);
const dialogFits = async (app: HandheldPage) => assert.equal(await app.run(`(() => {
  const r = document.querySelector('.cc-mobile-upload-dialog').getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
})()`), true, 'the dialog is on the screen');

const { app: desk, open, close } = await browserOf('admin', '/');
const guests: (() => Promise<unknown>)[] = [close];
try {
  // ── A folder, with the mouse ──
  await click(desk, 'New Project');
  await desk.until(`/^#\\/editor\\//.test(location.hash)`, 'the project');
  const projectId = await desk.run<string>(`location.hash.split('/').pop()`);
  /** The media of the project on the server, once there are as many. */
  const stored = async (count: number): Promise<{ assets: readonly MediaAsset[]; folders: Map<string, string> }> => {
    let doc: ProjectDoc;
    await until(async () => { doc = (await loadOfflineStoredProject(projectId))!.doc; return doc.assets.length === count; }, () => `${doc.assets.length} instead of ${count}`, 60);
    return { assets: doc!.assets, folders: new Map(doc!.mediaFolders?.map(({ id, name }) => [id, name])) };
  };
  await click(desk, 'More actions');
  await desk.shoot(SHOTS, 'import-menu');
  await click(desk, 'Server, NAS and links');
  await dialogFits(desk);
  await desk.shoot(SHOTS, 'import-desk');
  await click(desk, 'Import folder…');
  await click(desk, 'NAS');
  await click(desk, 'trip');
  await click(desk, 'Import');
  const { assets, folders } = await stored(2);
  assert.deepEqual(assets.map(({ name, folderId }) => [name, folders.get(folderId!)]).sort(), [['boat.mp4', 'day 1'], ['harbour.mp4', 'trip']]);
  assert.deepEqual(readdirSync(uploadDir()).filter((name) => name.endsWith('.mp4')), [], 'nothing was copied');
  await desk.shoot(SHOTS, 'import-done');
  // Once more: everything is there.
  await click(desk, 'More actions');
  await click(desk, 'Server, NAS and links');
  await click(desk, 'Import folder…');
  await click(desk, 'NAS');
  await click(desk, 'trip');
  await click(desk, 'Import');
  await shows(desk, 'Already in the project: 2.');
  await stored(2);

  // ── The phone of a member ──
  accounts.grant('ana', projectId, 'editor');
  await desk.open('/login');
  const ana = await browserOf('ana', `/#/editor/${projectId}`);
  guests.push(ana.close);
  await ana.app.until(`location.hash === '#/editor/${projectId}' && document.querySelector('.cc-timeline')`, 'the project after the login', 60);
  await click(ana.app, 'More actions');
  assert.equal(await ana.app.run(`document.body.innerText.includes('Server, NAS')`), false, 'a member is not offered the folders');
  await click(ana.app, 'Upload from phone');
  await ana.app.until(`document.querySelector('${DIALOG} img')?.naturalWidth > 0`, 'the code');
  assert.equal(await ana.app.run(`document.querySelector('${DIALOG} code').innerText`), `${origin}/#/editor/${projectId}`);
  await dialogFits(ana.app);
  await ana.app.shoot(SHOTS, 'import-phone');
  await ana.app.open('/login');

  // ── Controller and fingers ──
  for (const input of ['pad', 'finger'] as const) {
    const app = await (input === 'pad' ? open(1920, 1080, `/?ui=handheld#/editor/${projectId}`, true) : open(1280, 800, `/?ui=handheld#/editor/${projectId}`));
    if (input === 'finger') await app.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const hands = input === 'pad' ? padHands(app) : touchHands(app);
    await app.until(`document.querySelector('.hh-timeline')`, 'the editor', 60);
    await hands.choose('Media', '.hh-topbar');
    await hands.choose('More actions', '.hh-sheet');
    await app.shoot(SHOTS, `import-menu-${input}`);
    await hands.choose('Server, NAS and links', DIALOG);
    await dialogFits(app);
    await app.shoot(SHOTS, `import-${input}`);
    await hands.choose('Choose files', DIALOG);
    await hands.choose('NAS', DIALOG);
    await hands.choose(`${input}.mp4`, DIALOG);
    await hands.choose('Import', '[role=dialog]:last-of-type');
    const { assets: now } = await stored(input === 'pad' ? 3 : 4);
    assert(now.some(({ name }) => name === `${input}.mp4`));
    await hands.choose('More actions', '.hh-sheet');
    await hands.choose('Upload from phone', DIALOG);
    await app.until(`document.querySelector('${DIALOG} img')?.naturalWidth > 0`, 'the code');
    await dialogFits(app);
    await app.shoot(SHOTS, `import-phone-${input}`);
    await hands.choose('Close', '.cc-mobile-upload-dialog');
    await app.until(`!document.querySelector('.cc-mobile-upload-dialog')`, 'the end of the dialog');
    await app.open('/login');
    await wait(200);
  }
} catch (error) {
  await desk.shoot(SHOTS, 'import-failed').catch(() => undefined);
  throw error;
} finally {
  await Promise.all(guests.map((end) => end()));
}
accounts.close();
await stop();
console.log(`server-import.browser.verify: ok`);
process.exit();
