// Emptying the trash and cleaning up media in a real browser, with the answers of the real server: with a mouse and
// a keyboard in the layout of the desktop, and with a controller and with fingers in the one for handhelds.
import { createTestProject } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openBrowser } from '@remotion/renderer';
import { build } from 'esbuild';
import { HOSTED_META, MEDIA_CLEANUP_PATH, TRASH_PATH } from '../../shared/hosted-editor.ts';
import { handheldPage } from '../../src/handheld/handheldApp.verify-support.ts';
import { padHands, touchHands } from '../../src/handheld/hands.verify-support.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { API_PREFIX, ERROR_STATUS, type JsonObject } from '../headless/contract.ts';
import { toApiError } from '../headless/dispatch.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { uploadDir } from '../media-dir.ts';
import { setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { principalFor } from './principal.ts';
import { TestAccounts } from './test-web.ts';
import { handleMediaCleanup, handleTrash } from './trash.ts';

const DAY = 24 * 60 * 60 * 1000;
mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * DAY }); // Every file of this verify is two days old.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../../src/hosted/hostedCleanup.verify.entry.tsx', import.meta.url))],
  bundle: true, write: false, outdir: 'out', format: 'esm', jsx: 'automatic', logLevel: 'error',
  external: ['/fonts/*', '*.woff2'], define: { 'import.meta.env': '{}' }, loader: { '.svg': 'dataurl', '.png': 'dataurl' },
});
const file = (extension: string) => bundle.outputFiles.find(({ path }) => path.endsWith(extension))!.contents;
const accounts = new TestAccounts();
const sessions = Object.fromEntries((['admin', 'vera'] as const).map((login) => [login, accounts.sessionFor(accounts.add(login, login === 'admin'))!]));
/** Who the page is for. */
let who = 'admin';
const html = () => {
  const meta = JSON.stringify({ user: sessions[who]!.user }).replaceAll('"', '&quot;');
  return `<!doctype html><meta name="${HOSTED_META}" content="${meta}"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>`;
};
const api = createHeadlessApi();
// As behind the gate, which has a verify of its own.
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const session = sessions[who]!;
  if (url.pathname.startsWith(API_PREFIX)) return api.handle(req, res, (_req, projectId) => principalFor(session, accounts, projectId));
  const handle = { [TRASH_PATH]: handleTrash, [MEDIA_CLEANUP_PATH]: handleMediaCleanup }[url.pathname];
  if (!handle) {
    const [type, body] = url.pathname === '/app.js' ? ['text/javascript', file('.js')] : url.pathname === '/app.css' ? ['text/css', file('.css')] : ['text/html; charset=utf-8', html()];
    return void res.writeHead(200, { 'Content-Type': type as string }).end(body);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as JsonObject : undefined;
  return handle({ req, url, session, accounts, body }, res).catch((error: unknown) => {
    const { code, message } = toApiError(error, 'test');
    res.writeHead(ERROR_STATUS[code], { 'Content-Type': 'application/json' }).end(JSON.stringify({ code, error: message }));
  });
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

mkdirSync(uploadDir(), { recursive: true });
const put = (...names: string[]) => { for (const name of names) writeFileSync(join(uploadDir(), name), 'x'.repeat(2048)); };
const has = (name: string) => existsSync(join(uploadDir(), name));
/** New projects in the trash. */
async function trash(...names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const name of names) ids.push((await createTestProject(name)).id);
  await withAtomicProjectStore((store) => {
    const projects = store.readEntry('projects').value as Array<{ id: string }>;
    store.writeEntry('projects', projects.map((project) => (ids.includes(project.id) ? { ...project, deletedAt: Date.now() } : project)));
  });
  return ids;
}
const left = async () => (await listExternalProjects(true)).map(({ name, deletedAt }) => `${name}${deletedAt ? ' (trash)' : ''}`).sort();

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
const shows = (app: App, text: string) => app.until(`document.querySelector('${DIALOG}')?.innerText.includes(${JSON.stringify(text)})`, `"${text}"`);
const isClosed = (app: App) => app.until(`!document.querySelector('${DIALOG}')`, 'the end of the dialog');
const buttons = (app: App) => app.run<string[]>(`[...document.querySelectorAll('${DIALOG} button')].map((e) => (e.getAttribute('aria-label') ?? e.innerText).trim())`);
/** With the mouse, in the middle of the first control with this name. */
async function click(app: App, name: string) {
  const control = `[...(document.querySelector('${DIALOG}') ?? document).querySelectorAll('button, input')].find((e) => (e.getAttribute('aria-label') ?? e.innerText).trim() === ${JSON.stringify(name)})`;
  await app.until(`(${control}) && !(${control}).disabled`, name);
  const { x, y } = await app.run<{ x: number; y: number }>(`(() => { const r = (${control}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await app.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}
const key = async (app: App, name: string) => {
  for (const type of ['keyDown', 'keyUp']) await app.cdp.send('Input.dispatchKeyEvent', { type, key: name, code: name, ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}), windowsVirtualKeyCode: { Escape: 27, Enter: 13 }[name] });
};
const tooSmall = (app: App) => app.run<string[]>(`[...document.querySelectorAll('${DIALOG} button, ${DIALOG} label')].filter((e) => { const r = e.getBoundingClientRect(); return r.width < 43.5 || r.height < 43.5; }).map((e) => e.outerHTML)`);
const HANDHELD = '/?ui=handheld';

try {
  // ── Mouse and keyboard ──
  await trash('Old film', 'Trailer', 'Interview');
  const desk = await open('/', 1280, 800);
  await click(desk, 'Trash');
  await shows(desk, 'Old film');
  await click(desk, 'Delete for good'); // The newest is first.
  await shows(desk, 'Delete "Interview" for good?');
  await shows(desk, 'the exported files on the server');
  await desk.shoot(process.env.HH_SHOTS, 'trash-question');
  // The way out has the focus, and Escape is one too.
  await key(desk, 'Enter');
  await shows(desk, 'Trailer');
  await click(desk, 'Delete for good');
  await shows(desk, 'for good?');
  await key(desk, 'Escape');
  await shows(desk, 'Trailer');
  assert.deepEqual(await left(), ['Interview (trash)', 'Old film (trash)', 'Trailer (trash)']);
  await click(desk, 'Delete for good');
  await click(desk, 'Delete for good');
  await desk.until(`!document.querySelector('${DIALOG}').innerText.includes('Interview')`, 'the end of the project');
  assert.deepEqual(await left(), ['Old film (trash)', 'Trailer (trash)']);
  await click(desk, 'Restore');
  await desk.until(`!document.querySelector('${DIALOG}').innerText.includes('Trailer')`, 'the restored project');
  assert.deepEqual(await left(), ['Old film (trash)', 'Trailer']);
  await click(desk, 'Empty trash');
  await click(desk, 'Delete for good');
  await shows(desk, 'The trash is empty');
  assert.deepEqual(await left(), ['Trailer']);
  await key(desk, 'Escape');
  await isClosed(desk);

  // Only what is still unused goes, and only after a second question.
  put('a.mp4', 'b.mp4', 'c.mp4');
  await click(desk, 'Open cleanup');
  await shows(desk, 'c.mp4');
  await shows(desk, '3 selected · 6 KB');
  await shows(desk, 'Backups of the server are not touched');
  await click(desk, 'c.mp4');
  await click(desk, 'Delete selected');
  await shows(desk, 'cannot be brought back');
  await desk.shoot(process.env.HH_SHOTS, 'cleanup');
  await key(desk, 'Escape');
  await shows(desk, 'Delete selected');
  assert(has('a.mp4'));
  await setStoredEntry('versions:somewhere', [{ doc: { src: '/media/uploads/b.mp4' } }]);
  await click(desk, 'Delete selected');
  await click(desk, 'Confirm Delete');
  await shows(desk, 'Deleted 1 files · 1 are in use by now and stay');
  assert.deepEqual(['a.mp4', 'b.mp4', 'c.mp4'].map(has), [false, true, true]);
  await key(desk, 'Escape');
  await isClosed(desk);

  // ── A controller ──
  await trash('Old film', 'Teaser');
  const pad = await open(HANDHELD, 1920, 1080, true);
  const hands = padHands(pad);
  await hands.choose('Trash');
  await shows(pad, 'Teaser');
  await hands.choose('Empty trash', DIALOG);
  await shows(pad, 'Delete the 2 projects in the trash for good?');
  await pad.shoot(process.env.HH_SHOTS, 'trash-pad');
  await hands.back();
  await shows(pad, 'Teaser');
  await hands.choose('Empty trash', DIALOG);
  await hands.choose('Delete for good', DIALOG);
  await shows(pad, 'The trash is empty');
  assert.deepEqual(await left(), ['Trailer']);
  await hands.back();
  await isClosed(pad);
  put('d.mp4');
  await hands.choose('Open cleanup');
  await shows(pad, 'd.mp4');
  await hands.choose('c.mp4', DIALOG);
  await shows(pad, '1 selected');
  await hands.choose('Delete selected', DIALOG);
  await hands.choose('Confirm Delete', DIALOG);
  await shows(pad, 'Deleted 1 files');
  assert.deepEqual(['c.mp4', 'd.mp4'].map(has), [true, false]);
  await pad.shoot(process.env.HH_SHOTS, 'cleanup-pad');

  // ── Fingers. Somebody who is no owner of a project cannot delete it ──
  const touch = await open(HANDHELD, 1280, 800);
  await touch.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const fingers = touchHands(touch);
  await fingers.choose('Open cleanup');
  await shows(touch, 'c.mp4');
  assert.deepEqual(await tooSmall(touch), [], 'large enough for a finger');
  const [mine, shared] = await trash('Mine', 'Shared');
  accounts.roles.set(`id-vera ${mine}`, 'owner');
  accounts.roles.set(`id-vera ${shared}`, 'editor');
  who = 'vera';
  await touch.open(HANDHELD);
  await fingers.choose('Trash');
  await shows(touch, 'Shared');
  assert.deepEqual(await buttons(touch), ['Empty trash', 'Close', 'Restore', 'Restore', 'Delete for good']);
  assert.deepEqual(await tooSmall(touch), [], 'large enough for a finger');
  await fingers.choose('Empty trash', DIALOG);
  await shows(touch, 'Delete "Mine" for good?');
  await shows(touch, 'Projects that stay: 1.');
  await touch.shoot(process.env.HH_SHOTS, 'trash-touch');
  assert.deepEqual(await tooSmall(touch), [], 'large enough for a finger');
  await fingers.choose('Delete for good', DIALOG);
  await touch.until(`!document.querySelector('${DIALOG}').innerText.includes('Mine')`, 'the end of the project');
  assert.deepEqual(await left(), ['Shared (trash)', 'Trailer']);
  assert.deepEqual(await buttons(touch), ['Close', 'Restore']);
} finally {
  await browser.close({ silent: true });
  server.close();
  server.closeAllConnections();
}
console.log('trash.browser.verify: ok');
process.exit();
