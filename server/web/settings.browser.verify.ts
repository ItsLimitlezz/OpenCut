// What an admin of a server finds in Settings beside the keys, in a real browser with a real `occ serve`: the size of
// the interface, at which the timeline still does what the mouse means, and the folder of the projects, which the
// server moves while the page waits. With a mouse in the layout of the desktop, and back with a controller.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openBrowser } from '@remotion/renderer';
import { handheldPage, wait } from '../../src/handheld/handheldApp.verify-support.ts';
import { padHands } from '../../src/handheld/hands.verify-support.ts';
import { openAccounts } from './accounts.ts';
import { approveForTest } from './test-folders.ts';
import { startWebService } from './test-service.ts';

const PASSWORD = 'a long enough password';
const SHOTS = process.env.HH_SHOTS;
const DATABASE = 'project-store-v1.sqlite3';
const { Disk } = approveForTest({ Disk: 'write' }) as { Disk: string };

const project = await createTestProject('Holiday'); // Two titles of one second each.
const accounts = openAccounts();
for (const login of ['vera', 'ana']) await accounts.acceptInvitation(accounts.addUser({ login, isAdmin: login === 'vera' }).code, PASSWORD);
accounts.grant('ana', project.id, 'owner');
accounts.close();
const { origin, launcher, stop } = await startWebService({
  canExport: false, env: { OPENCHATCUT_DATA_DIR: undefined, OPENCHATCUT_DEFAULT_DATA_DIR: join(TEST_ROOT, 'library') },
});
const browser = await openBrowser('chrome', { browserExecutable: launcher, chromiumOptions: { gl: 'swangle' }, logLevel: 'error' });

async function open(width: number, height: number, pad = false) {
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
  const app = await handheldPage(page, origin, { pad });
  await app.resize(width, height);
  return app;
}
type App = Awaited<ReturnType<typeof open>>;
async function logIn(app: App, login: string): Promise<void> {
  await app.open('/login');
  await app.until(`document.querySelector('#login')`, 'the login page');
  await app.run(`document.querySelector('#login').value = '${login}', document.querySelector('#password').value = '${PASSWORD}', document.querySelector('form').requestSubmit()`);
  await app.until(`location.pathname === '/' && document.querySelector('#root button')`, 'the editor', 60);
}
/** The window of the editor, which is in a frame when the interface has another size. */
const EDITOR = `(document.querySelector('#cc-scaled-page')?.contentWindow ?? window)`;
/** Where something in the editor is on the screen. */
const placeOf = (app: App, element: string) => app.run<{ left: number; top: number; width: number; height: number }>(`(() => {
  const frame = document.querySelector('#cc-scaled-page'), editor = ${EDITOR}, r = ((document) => ${element})(editor.document).getBoundingClientRect();
  const scale = frame ? frame.getBoundingClientRect().width / editor.innerWidth : 1;
  return { left: r.left * scale, top: r.top * scale, width: r.width * scale, height: r.height * scale };
})()`);
const mouse = (app: App, type: string, x: number, y: number) => app.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
async function clickAt(app: App, x: number, y: number): Promise<void> {
  await mouse(app, 'mousePressed', x, y);
  await mouse(app, 'mouseReleased', x, y);
}
/** With the mouse, in the middle of the last button with this name: a dialog comes after the page behind it. */
async function click(app: App, name: string): Promise<void> {
  const button = `[...document.querySelectorAll('button, summary')].filter((e) => [e.getAttribute('aria-label'), e.title, e.innerText?.trim()].includes(${JSON.stringify(name)}) && !e.disabled).at(-1)`;
  await app.until(`((document) => ${button})(${EDITOR}.document)`, name, 60);
  const { left, top, width, height } = await placeOf(app, button);
  await clickAt(app, left + width / 2, top + height / 2);
}
const shows = (app: App, words: string) => app.until(`${EDITOR}.document.body.innerText.includes(${JSON.stringify(words)})`, `"${words}"`, 90);

// ── The size of the interface ───────────────────────────────────────────────

const clip = (index: number) => `[...document.querySelectorAll('[data-timeline-clip]')].sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[${index}]`;
const timecode = `${EDITOR}.document.querySelector('.cc-timeline-timecode').textContent.split(' / ')[0]`;
const setScale = (app: App, scale: number) => app.run(`(() => {
  const select = ${EDITOR}.document.querySelector('select[aria-label="Interface scale"]');
  select.value = '${scale}';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
const seconds = (time: string) => time.split(':').map(Number).reduce((sum, part) => sum * 60 + part, 0);

const ana = await open(1280, 800);
await logIn(ana, 'ana');
await ana.open(`/#/editor/${project.id}`);
await ana.until(`((document) => ${clip(1)})(document)`, 'the timeline', 60);

/** Clicks the ruler twice, the second time where the second title begins, then drags that title by its own width, and back. */
async function usesTimeline(scale: number): Promise<void> {
  await ana.until(`Math.abs(innerWidth / ${EDITOR}.innerWidth - ${scale}) < 0.01 && ((document) => ${clip(1)})(${EDITOR}.document)`, `the size ${scale}`, 60);
  const ruler = await placeOf(ana, `document.querySelector('.cc-timeline-ruler')`);
  const title = await placeOf(ana, clip(1));
  await clickAt(ana, title.left + title.width / 2, ruler.top + ruler.height / 2);
  await clickAt(ana, title.left, ruler.top + ruler.height / 2); // At once: the time that is shown keeps up.
  await ana.until(`Math.abs(${timecode}.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) - 1) < 0.05`, 'the playhead at the second title');
  for (const way of [1, -1]) {
    const from = await placeOf(ana, clip(1));
    const [x, y] = [from.left + from.width / 2, from.top + from.height / 2];
    await mouse(ana, 'mousePressed', x, y);
    for (let step = 1; step <= 10; step += 1) {
      await mouse(ana, 'mouseMoved', x + (way * from.width * step) / 10, y);
      await wait(20);
    }
    await mouse(ana, 'mouseReleased', x + way * from.width, y);
    await ana.until(`Math.abs(((document) => ${clip(1)})(${EDITOR}.document).getBoundingClientRect().left * ${scale} - ${from.left + way * from.width}) < 3`, `the title ${way > 0 ? 'one second later' : 'where it was'}`);
  }
}
await usesTimeline(1);
await click(ana, 'Account');
await setScale(ana, 1.25);
await usesTimeline(1.25);
await ana.shoot(SHOTS, 'settings-scaled');
assert.equal(await ana.run('location.href'), `${origin}/#/editor/${project.id}`, 'the address is that of the project');
await click(ana, 'Account');
await setScale(ana, 0.8); // Now at once, without loading anything.
await usesTimeline(0.8);
assert(seconds(await ana.run(timecode)) > 0, 'still the same page');
await ana.run('window.isOld = true, location.reload()');
await ana.until('!window.isOld', 'the page again', 60);
await usesTimeline(0.8);
// It belongs to her in this browser, not to the server, and the login page is not in a frame.
await click(ana, 'Account');
await click(ana, 'Log out');
await ana.until(`location.pathname === '/login' && !document.querySelector('iframe')`, 'the login page', 60);

// ── The folder of the projects ──────────────────────────────────────────────

const vera = await open(1280, 800);
await logIn(vera, 'vera');
assert.equal(await vera.run(`document.querySelector('iframe')`), null, 'the size of somebody else');
await click(vera, 'Settings · API Keys');
await click(vera, 'Default project location');
await shows(vera, 'On the server\'s own disk');
await click(vera, 'Choose folder'); // The last one: that of the media.
await click(vera, 'Cancel');
await vera.run(`document.querySelector('[role=group][aria-label="Projects folder"] button').click()`);
await click(vera, 'Disk');
await click(vera, 'Choose this folder');
await shows(vera, 'Disk / CTD Edit Studio');
await vera.shoot(SHOTS, 'settings-folders');
assert(!existsSync(join(Disk, 'CTD Edit Studio')), 'nothing happens before somebody agrees');
await click(vera, 'Move files');
await shows(vera, 'It comes back by itself');
await vera.shoot(SHOTS, 'settings-moving');
await shows(vera, 'The files of the server were moved.');
await shows(vera, 'GB free');
await vera.shoot(SHOTS, 'settings-moved');
assert(existsSync(join(Disk, 'CTD Edit Studio', DATABASE)));
// The storage in the cloud says what it does here, and shows no secret.
await click(vera, 'Cloudflare R2');
await shows(vera, 'this does not replace a backup');
await click(vera, 'Close');
await shows(vera, 'Holiday');

// ── Back, with a controller ─────────────────────────────────────────────────

const pad = await open(1920, 1080, true);
await pad.open(`/?ui=handheld#/editor/${project.id}`);
await pad.until(`document.querySelector('.hh-timeline')`, 'the handheld layout', 90);
const hands = padHands(pad);
await pad.press('menu');
await hands.choose('Settings', '.hh-sheet-menu');
await hands.choose('Default project location');
assert.equal(await pad.run(`document.body.innerText.includes('Interface scale')`), false, 'this layout fits itself to the screen');
await hands.choose('Use the server\'s own disk', '[aria-label="Projects folder"]');
await pad.shoot(SHOTS, 'settings-pad');
await hands.choose('Move files');
await hands.choose('OK', '[role=dialog], [role=alertdialog]');
await shows(pad, 'It comes back by itself');
await shows(pad, 'The files of the server were moved.');
assert(existsSync(join(TEST_ROOT, 'library', DATABASE)));

await browser.close({ silent: true });
await stop();
console.log('settings.browser.verify: ok');
process.exit();
