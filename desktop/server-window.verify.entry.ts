// Runs inside Electron, started by server-window.verify.ts: the real module against real https servers of this machine.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { createServer as createPlainServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import { SERVER_CHANNELS, SERVER_WINDOW, type ServerAnswer } from '../shared/server-connection.ts';
import { TrustedServers } from './server-trust.ts';
import { connectToServer, installServerConnection } from './server-window.ts';
import { installResponsiveWindowScale, isHandheldWindow, setHandheldWindow } from './window-scale.ts';

const folder = process.env.OCC_VERIFY_FOLDER!;
const read = (name: string) => readFileSync(join(folder, `${name}.pem`), 'utf8');
const print = (name: string) => new X509Certificate(read(name)).fingerprint256;
/** The certificates that the server shows, and the root that it offers beside them. */
const identity = (leaf: string, middle: string, root: string) => ({ key: read(`${leaf}-key`), cert: read(leaf) + read(middle), root: read(root) });
const FIRST = identity('leaf', 'middle', 'root');
const RENEWED = identity('leaf-renewed', 'middle-renewed', 'root');
const OTHER = identity('leaf-other', 'middle-other', 'root-other');

let shown = FIRST;
let status = 200;
let isSlow = false;
let isEmpty = false;
const visits: string[] = [];
const PAGE = '<!doctype html><title>OpenChatCut</title><p>editor</p><form hidden action="/login"></form>';
const server: Server = createServer(FIRST, (request, response) => {
  const path = request.url!;
  visits.push(path);
  if (path === '/openchatcut.crt') return response.end(shown.root);
  if (path === '/elsewhere') return response.writeHead(302, { Location: 'https://elsewhere.test/' }).end();
  if (path === '/export') return response.writeHead(200, { 'Content-Disposition': 'attachment; filename="my film.mp4"' }).end('film');
  if (path === '/login' && isSlow) return;
  response.writeHead(status, { 'Content-Type': 'text/html' }).end(status !== 200 ? '' : isEmpty && path !== '/login' ? '<!doctype html><div id="root"></div><script type="module" src="/gone.js"></script>' : PAGE);
});
const listen = async (target: Server | ReturnType<typeof createPlainServer>) => {
  await new Promise<void>((resolve) => { target.listen(0, '127.0.0.1', resolve); });
  return (target.address() as AddressInfo).port;
};
const show = (next: typeof FIRST) => {
  shown = next;
  server.setSecureContext(next);
  server.closeAllConnections();
};

async function until(condition: () => unknown, what: string, seconds = 15): Promise<void> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(20)) if (await condition()) return;
  assert.fail(`timed out waiting for ${what}`);
}

async function main(): Promise<void> {
  await app.whenReady();
  const external: string[] = [];
  shell.openExternal = async (url) => { external.push(url); };
  const downloads = join(folder, 'downloads');
  app.setPath('downloads', downloads);
  const port = await listen(server);
  const origin = `https://127.0.0.1:${port}`;

  const parent = new BrowserWindow({ show: false, width: 1280, height: 800 });
  installResponsiveWindowScale(parent);
  await parent.loadURL('data:text/html,<p>the project list</p>');
  const lost: unknown[] = [];
  parent.webContents.send = (_channel, ...values) => { lost.push(...values); };
  const file = join(app.getPath('userData'), 'trusted-servers.json');
  const connect = (address: string, accepted?: string, servers = new TrustedServers(file)) => connectToServer(parent, servers, address, accepted);
  const serverWindow = () => BrowserWindow.getAllWindows().find((win) => win !== parent);
  const run = <T>(source: string): Promise<T> => serverWindow()!.webContents.executeJavaScript(source, true) as Promise<T>;
  const close = async () => {
    serverWindow()!.close();
    await until(() => !serverWindow(), 'the window to close');
  };
  const asks = (answer: ServerAnswer, root: string, isChanged: boolean, host = '127.0.0.1') => (
    assert.deepEqual(answer, { state: 'unknown-certificate', host, fingerprint: print(root), isChanged }));
  const step = (done: string) => console.log(`  ${done}`);

  // ── Trust ──
  asks(await connect(origin), 'root', false);
  asks(await connect(origin, print('root-other')), 'root', false);
  assert.equal(existsSync(file), false, 'looking stores nothing');
  assert.equal(serverWindow(), undefined, 'and opens nothing');
  assert.deepEqual(await connect(origin, print('root')), { state: 'opened', origin });
  await close();
  step('asks for an unknown certificate, and opens once its root is accepted');

  show(RENEWED);
  assert.equal((await connect(origin)).state, 'opened', 'after a new start, a new certificate from the same root needs no question');
  await close();
  asks(await connect(`https://localhost:${port}`), 'root', false, 'localhost');
  step('knows the root again, but only for the host it was accepted for');

  show(OTHER);
  asks(await connect(origin), 'root-other', true);
  asks(await connect(origin, print('root')), 'root-other', true);
  show({ ...OTHER, root: FIRST.root });
  asks(await connect(origin), 'middle-other', true);
  step('warns about another root, also when it shows the accepted one beside it');

  for (const leaf of ['leaf-name', 'leaf-old']) {
    show(identity(leaf, 'middle', 'root'));
    assert.deepEqual(await connect(origin, print('root')), { state: 'bad-certificate' }, leaf);
  }
  show(FIRST);
  step('opens nothing with a wrong name or an expired certificate, even from the accepted root');

  // ── The window ──
  assert.equal((await connect(origin)).state, 'opened');
  assert.deepEqual(await run(`({ app: typeof window.openChatCutDesktop, require: typeof require, process: typeof process, electron: typeof electron })`),
    { app: 'undefined', require: 'undefined', process: 'undefined', electron: 'undefined' });
  assert.equal(await run(`navigator.userAgent.endsWith(' ${SERVER_WINDOW}')`), true);
  const { sandbox, nodeIntegration, preload } = (serverWindow()!.webContents as unknown as { getLastWebPreferences(): object }).getLastWebPreferences() as Record<string, unknown>;
  assert.deepEqual({ sandbox, nodeIntegration, preload }, { sandbox: true, nodeIntegration: false, preload: undefined });
  installServerConnection('http://127.0.0.1:1');
  const handler = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: object, ...args: unknown[]) => unknown> })._invokeHandlers.get(SERVER_CHANNELS.connect)!;
  await assert.rejects(async () => handler({ senderFrame: serverWindow()!.webContents.mainFrame, sender: serverWindow()!.webContents }, origin), /untrusted/);
  await run(`localStorage.setItem('mark', 'server')`);
  assert.equal((await session.defaultSession.cookies.get({})).length, 0);
  step('gives the page no way to the app');

  const here = () => serverWindow()!.webContents.getURL();
  for (const url of ['https://elsewhere.test/page', `http://127.0.0.1:${port}/`]) {
    await run(`location.href = '${url}'; 0`);
    await until(() => external.includes(url), `${url} in the browser of the system`);
  }
  await run(`location.href = '/elsewhere'; 0`);
  await until(() => external.includes('https://elsewhere.test/'), 'a redirect to leave');
  await run(`location.href = 'file:///etc/hostname'; 0`).catch(() => undefined);
  await run(`window.open('https://elsewhere.test/new'); window.open('/own'); 0`);
  await until(() => external.includes('https://elsewhere.test/new'), 'a new window to leave');
  assert.equal(external.length, 4);
  assert.deepEqual([here(), BrowserWindow.getAllWindows().length], [`${origin}/`, 2], 'the window stays where it is, and alone');
  step('stays on its server and sends links to the browser of the system');

  const denied = (source: string) => run(`${source}.then(() => 'allowed', (error) => error.name)`);
  let questions = 0;
  dialog.showMessageBox = (async () => { questions += 1; return { response: 0, checkboxChecked: false }; }) as typeof dialog.showMessageBox;
  assert.equal(await denied(`navigator.mediaDevices.getUserMedia({ video: true })`), 'NotAllowedError');
  assert.equal(questions, 1, 'the person has said no; screen-share.verify.ts has the rest');
  assert.equal(await denied(`new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, ({ code }) => reject({ name: code })))`), 1);
  assert.equal(await denied(`navigator.clipboard.readText()`), 'NotAllowedError');
  assert.deepEqual(await run(`Promise.all(['camera', 'geolocation', 'notifications', 'microphone'].map(async (name) => (await navigator.permissions.query({ name })).state))`),
    ['denied', 'denied', 'denied', 'granted']);
  step('may use the microphone, but no camera, place, clipboard or notifications');

  // ── Closing ──
  await run(`addEventListener('beforeunload', (event) => event.preventDefault()); 0`);
  await run(`location.reload(); 0`);
  await sleep(300);
  assert.equal(BrowserWindow.getAllWindows().length, 2, 'a reload that the page refuses closes nothing');
  serverWindow()!.close();
  await sleep(300);
  assert.equal(BrowserWindow.getAllWindows().length, 2, 'the page gets time for its last changes');
  await until(() => !serverWindow(), 'the window to go in the end');
  assert.equal((await connect(origin)).state, 'opened');
  assert.equal(await run(`localStorage.getItem('mark')`), 'server', 'the storage of a server lasts');
  let path: string | undefined;
  serverWindow()!.webContents.session.once('will-download', (_event, item) => { path = item.getSavePath(); item.cancel(); });
  await run(`location.href = '/export'; 0`);
  await until(() => path !== undefined, 'a download');
  assert.equal(path, '', 'on the desktop the save dialog asks');
  await run(`window.close(); 0`).catch(() => undefined);
  await until(() => !serverWindow(), 'the page to close its window');
  step('closes when the page asks for it, and after a page has kept what it had');

  // ── More than one wish ──
  isSlow = true;
  const givenUp = connect(origin);
  await until(() => visits.at(-1) === '/login', 'the server to be asked');
  assert.deepEqual(await connect(''), { state: 'bad-address' });
  assert.deepEqual(await givenUp, { state: 'unreachable' });
  isSlow = false;
  const answers = await Promise.all([connect(origin), connect(origin)]);
  assert.deepEqual(answers.map(({ state }) => state), ['unreachable', 'opened']);
  assert.equal(BrowserWindow.getAllWindows().length, 2, 'one window, however often somebody asks');
  await close();
  step('opens nothing for somebody who no longer waits');

  // ── Handheld ──
  setHandheldWindow(parent, true);
  assert.equal((await connect(origin)).state, 'opened');
  assert.equal(here(), `${origin}/?ui=handheld`);
  assert.equal(isHandheldWindow(serverWindow()!), true, 'which puts it on the full screen; the platform without a screen has none');
  await until(() => run(`Math.abs(innerWidth - 1280) < 4`), 'the size of the handheld layout');
  for (const name of ['my film.mp4', 'my film (1).mp4']) {
    await run(`location.href = '/export'; 0`);
    await until(() => existsSync(join(downloads, name)) && readFileSync(join(downloads, name), 'utf8') === 'film', name);
  }
  assert.deepEqual(readdirSync(downloads).sort(), ['my film (1).mp4', 'my film.mp4']);
  step('is full screen on a handheld, and saves into Downloads');

  // ── A server that is gone ──
  status = 502;
  await run(`location.reload(); 0`).catch(() => undefined);
  await until(() => !serverWindow(), 'the window of a server that is down to go');
  assert.deepEqual(await connect(origin), { state: 'unreachable' });
  status = 200;
  isEmpty = true;
  assert.equal((await connect(origin)).state, 'opened');
  await until(() => !serverWindow(), 'an empty page to go', 30);
  isEmpty = false;
  assert.equal((await connect(origin)).state, 'opened');
  serverWindow()!.webContents.forcefullyCrashRenderer();
  await until(() => !serverWindow(), 'a crashed window to go');
  assert.equal((await connect(origin)).state, 'opened');
  show(OTHER);
  await run(`location.reload(); 0`).catch(() => undefined);
  await until(() => !serverWindow(), 'the window of another server to go');
  asks(await connect(origin), 'root-other', true);
  assert.deepEqual(await connect(origin, print('root-other')), { state: 'needs-restart' }, 'Chromium remembers that it was turned down');
  assert.equal(serverWindow(), undefined);
  show(FIRST);
  assert.deepEqual(await connect(origin, print('root')), { state: 'opened', origin });
  server.close();
  server.closeAllConnections();
  await run(`location.reload(); 0`).catch(() => undefined);
  await until(() => !serverWindow(), 'the window without a server to go');
  assert.deepEqual(lost, ['unreachable', 'unreachable', 'stopped', 'unreachable', 'unreachable'].map((state) => ({ origin, state })));
  assert.deepEqual(await connect(origin), { state: 'unreachable' });
  const plain = createPlainServer((_request, response) => response.end('a router'));
  assert.deepEqual(await connect(`http://127.0.0.1:${await listen(plain)}`), { state: 'not-openchatcut' });
  plain.close();
  // The editor of the app itself, or one at the end of a tunnel.
  const local = createPlainServer((_request, response) => response.end('<!doctype html><title>OpenChatCut</title><div id="root"></div>'));
  assert.deepEqual(await connect(`http://127.0.0.1:${await listen(local)}`), { state: 'not-openchatcut' }, 'without a login it has no way back');
  local.close();
  assert.deepEqual(await connect('http://192.168.1.20'), { state: 'bad-address' });
  step('goes back to the app instead of an empty page');

  // ── The end of the app ──
  const last = await listen(createPlainServer((_request, response) => response.end(PAGE)));
  assert.equal((await connect(`http://127.0.0.1:${last}`)).state, 'opened');
  await run(`addEventListener('beforeunload', (event) => event.preventDefault()); 0`);
  const everythingClosed = new Promise<void>((resolve) => { app.once('window-all-closed', () => resolve()); });
  parent.close();
  await everythingClosed;
  step('closes with the project list, after a page has kept what it had');
}

main().then(() => app.exit(0), (error: unknown) => {
  console.error(error);
  app.exit(1);
});
