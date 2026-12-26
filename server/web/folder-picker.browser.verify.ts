// The picker of folders in a real browser, with the answers of the real server: with a mouse and a keyboard in the
// layout of the desktop, and with a controller and with fingers in the one for handhelds.
import '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from '@remotion/renderer';
import { build } from 'esbuild';
import { APPROVED_FOLDERS_PATH, type ApprovedPath } from '../../shared/hosted-editor.ts';
import { handheldPage } from '../../src/handheld/handheldApp.verify-support.ts';
import { padHands, touchHands } from '../../src/handheld/hands.verify-support.ts';
import { ApiError, ERROR_STATUS } from '../headless/contract.ts';
import type { WebCall } from './contract.ts';
import { handleApprovedFolders } from './folders.ts';
import { approveForTest, FOLDERS_DIR } from './test-folders.ts';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../../src/hosted/folderPicker.verify.entry.tsx', import.meta.url))],
  bundle: true, write: false, outdir: 'out', format: 'esm', jsx: 'automatic', logLevel: 'error',
  external: ['/fonts/*', '*.woff2'], define: { 'import.meta.env': '{}' },
});
const file = (extension: string) => bundle.outputFiles.find(({ path }) => path.endsWith(extension))!.contents;
const answer = (url: URL): [string, string | Uint8Array] => (
  url.pathname === '/app.js' ? ['text/javascript', file('.js')] : url.pathname === '/app.css' ? ['text/css', file('.css')]
    : ['text/html; charset=utf-8', '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>']);
const server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname !== APPROVED_FOLDERS_PATH) {
    const [type, body] = answer(url);
    res.writeHead(200, { 'Content-Type': type }).end(body);
    return;
  }
  // As behind the gate, which has a verify of its own.
  handleApprovedFolders({ req, url } as WebCall, res).catch((error: ApiError) => {
    res.writeHead(ERROR_STATUS[error.code], { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: error.code, error: error.message }));
  });
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const DIALOG = '[role=dialog]';
const browser = await openBrowser('chrome', { logLevel: 'error' });
async function open(path: string, width: number, height: number, pad = false) {
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
  const app = await handheldPage(page, origin, { pad });
  await app.resize(width, height);
  await app.open(path);
  await app.until(`document.querySelector('#root button')`, 'the page');
  return app;
}
type App = Awaited<ReturnType<typeof open>>;
const chosen = async (app: App) => {
  await app.until(`!document.querySelector('${DIALOG}')`, 'the end of the dialog');
  return app.run<ApprovedPath[] | ApprovedPath | null>(`(() => { const value = window.chosen ?? null; window.chosen = undefined; return value; })()`);
};
const shows = (app: App, text: string) => app.until(`document.querySelector('${DIALOG}')?.innerText.includes(${JSON.stringify(text)})`, `"${text}"`);
const rows = (app: App) => app.run<string[]>(`[...document.querySelectorAll('${DIALOG} [aria-busy] button')].map((e) => e.title)`);
/** With the mouse, in the middle of the button with this name. */
async function click(app: App, name: string) {
  const button = `[...document.querySelectorAll('button')].find((e) => (e.getAttribute('aria-label') ?? (e.title || e.innerText)) === ${JSON.stringify(name)})`;
  await app.until(`(${button}) && !(${button}).disabled`, name);
  const { x, y } = await app.run<{ x: number; y: number }>(`(() => { const r = (${button}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await app.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}
const key = async (app: App, name: string) => {
  for (const type of ['keyDown', 'keyUp']) await app.cdp.send('Input.dispatchKeyEvent', { type, key: name, code: name, ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}), windowsVirtualKeyCode: { Escape: 27, Enter: 13, Tab: 9 }[name] });
};

try {
  // ── Nothing is approved ──
  const desk = await open('/', 1280, 800);
  await click(desk, 'Open files');
  await shows(desk, './docker/folders.sh add');
  await desk.shoot(process.env.HH_SHOTS, 'folders-none');
  await key(desk, 'Escape');
  assert.equal(await chosen(desk), null);

  const { Videos, Drafts } = approveForTest({ Videos: 'read', Drafts: 'write', NAS: 'read' }) as { Videos: string; Drafts: string };
  rmSync(join(FOLDERS_DIR, 'NAS'), { recursive: true });
  mkdirSync(join(Videos, 'day 1/raw & more'), { recursive: true });
  mkdirSync(join(Drafts, 'JianYing'));
  for (const name of ['b.mp4', 'a.wav', 'notes.txt', 'day 1/c #1.mp4']) writeFileSync(join(Videos, name), 'x'.repeat(2048));

  // ── Mouse and keyboard ──
  await click(desk, 'Open files');
  await shows(desk, 'Not reachable now');
  await click(desk, 'Videos');
  await shows(desk, 'b.mp4');
  assert.deepEqual(await rows(desk), ['day 1', 'a.wav', 'b.mp4']);
  await click(desk, 'b.mp4');
  await click(desk, 'day 1');
  await shows(desk, 'Videos / day 1');
  await click(desk, 'c #1.mp4');
  await desk.shoot(process.env.HH_SHOTS, 'folders-files');
  await click(desk, 'Parent folder');
  await shows(desk, 'b.mp4');
  assert.equal(await desk.run(`document.querySelector('${DIALOG} [aria-pressed=true]').title`), 'b.mp4', 'still chosen');
  await click(desk, 'Select all');
  await click(desk, 'a.wav');
  await click(desk, 'Add');
  assert.deepEqual(await chosen(desk), [{ folder: 'Videos', path: 'day 1/c #1.mp4' }, { folder: 'Videos', path: 'b.mp4' }]);

  // What the server refuses is explained, and there is a way back.
  await click(desk, 'Open folder');
  await click(desk, 'NAS');
  await shows(desk, 'The server cannot open this folder');
  await click(desk, 'Parent folder');
  await shows(desk, 'Videos');
  // The keyboard goes on where the last button was. From a subfolder the name of the folder goes along.
  await key(desk, 'Enter');
  await shows(desk, 'day 1');
  assert.deepEqual(await rows(desk), ['day 1'], 'no files');
  await key(desk, 'Enter');
  await shows(desk, 'raw & more');
  await key(desk, 'Enter');
  await shows(desk, 'No folders in this folder');
  await click(desk, 'Choose this folder');
  assert.deepEqual(await chosen(desk), { folder: 'Videos', path: 'day 1/raw & more' });
  assert.equal(await desk.run(`document.activeElement.innerText`), 'Open folder', 'the focus is back');

  // ── A controller ──
  const pad = await open('/?ui=handheld', 1920, 1080, true);
  const hands = padHands(pad);
  await hands.choose('Open files');
  await hands.choose('Videos', DIALOG);
  await shows(pad, 'b.mp4');
  await hands.choose('a.wav', DIALOG);
  await hands.choose('day 1', DIALOG);
  await shows(pad, 'c #1.mp4');
  await hands.choose('c #1.mp4', DIALOG);
  await pad.shoot(process.env.HH_SHOTS, 'folders-pad');
  await hands.choose('Add', DIALOG);
  assert.deepEqual(await chosen(pad), [{ folder: 'Videos', path: 'a.wav' }, { folder: 'Videos', path: 'day 1/c #1.mp4' }]);
  await hands.choose('Open folder');
  await shows(pad, 'Drafts');
  await hands.back();
  assert.equal(await chosen(pad), null);

  // ── Fingers, and only what may be written ──
  const touch = await open('/?ui=handheld', 1280, 800);
  await touch.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const fingers = touchHands(touch);
  await fingers.choose('Open writable');
  await shows(touch, 'Read only');
  assert.deepEqual(await touch.run(`[...document.querySelectorAll('${DIALOG} [aria-busy] button')].map((e) => e.disabled)`), [true, false, true]);
  await fingers.choose('Drafts', DIALOG);
  await fingers.choose('JianYing', DIALOG);
  await shows(touch, 'Drafts / JianYing');
  await touch.shoot(process.env.HH_SHOTS, 'folders-touch');
  const small = await touch.run<string[]>(`[...document.querySelectorAll('${DIALOG} button')].filter((e) => { const r = e.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).map((e) => e.outerHTML)`);
  assert.deepEqual(small, [], 'large enough for a finger');
  await fingers.choose('Choose this folder', DIALOG);
  assert.deepEqual(await chosen(touch), { folder: 'Drafts', path: 'JianYing' });
} finally {
  await browser.close({ silent: true });
  server.close();
  server.closeAllConnections();
}
console.log('folder-picker.browser.verify: ok');
process.exit();
