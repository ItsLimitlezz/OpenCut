// The whole way in one go, with only a controller: the real desktop app opens a real `occ serve` behind a proxy with
// a certificate of its own. The person trusts it, logs in, uploads, cuts, exports, and comes back to the app. Only
// the picker of the system is played, because it does not listen to a controller. Skipped without Electron or openssl.
import { TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import { createServer as createSocketServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { build } from 'esbuild';
import { probeMediaFile } from '../server/plugins/probe-media.ts';
import { openAccounts } from '../server/web/accounts.ts';
import { typeWithPad, wayToKey } from '../server/web/login-pad.verify-support.ts';
import { putVideo } from '../server/web/media-test.ts';
import { startWebService } from '../server/web/test-service.ts';
import type { PadButton } from '../src/handheld/gamepad/stepPad.ts';
import { FAKE_PAD, handheldPage, type HandheldPage } from '../src/handheld/handheldApp.verify-support.ts';
import { padHands } from '../src/handheld/hands.verify-support.ts';
import { pageBuild, until } from '../src/hosted/testBrowser.ts';
import { AUTHORITY, certificate, ELECTRON_FLAGS, electronBinary, THIS_HOST } from './server-window.verify-support.ts';

const electron = electronBinary();
if (!electron) {
  console.log('server-journey.verify: skipped, there is no Electron or no openssl here');
  process.exit(0);
}
const PASSWORD = 'blue tram seven';
const step = (done: string) => console.log(`  ${done}`);

// ── the server, and the door that Caddy is for it ───────────────────────────

certificate(TEST_ROOT, 'root', null, AUTHORITY);
certificate(TEST_ROOT, 'middle', 'root', AUTHORITY);
certificate(TEST_ROOT, 'leaf', 'middle', THIS_HOST);
const pem = (name: string) => readFileSync(join(TEST_ROOT, `${name}.pem`), 'utf8');
const root = pem('root');
let servicePort = 0;
const proxy = createServer({ key: pem('leaf-key'), cert: pem('leaf') + pem('middle') }, (from, to) => {
  if (from.url === '/openchatcut.crt') return to.end(root);
  const forwarded = request({ port: servicePort, host: '127.0.0.1', method: from.method, path: from.url, headers: { ...from.headers, 'x-forwarded-for': '127.0.0.1' } }, (answer) => {
    to.writeHead(answer.statusCode!, answer.headers);
    answer.pipe(to);
  });
  forwarded.on('error', () => (to.headersSent ? to.destroy() : to.writeHead(502).end()));
  to.on('close', () => forwarded.destroy());
  from.pipe(forwarded);
}).listen(0, '127.0.0.1');
await once(proxy, 'listening');
const address = `https://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
const dist = await pageBuild(TEST_ROOT);
process.env.HOSTED_PAGE_DIST = dist; // The app shows the same page.
const service = await startWebService({ origin: address });
servicePort = service.port;
const accounts = openAccounts();
await accounts.acceptInvitation(accounts.addUser({ login: 'ana', isAdmin: true }).code, PASSWORD);
const video = putVideo('harbour.mp4', { seconds: 2 });

// ── the app ─────────────────────────────────────────────────────────────────

const home = join(TEST_ROOT, 'handheld');
const downloads = join(home, 'Downloads');
const program = join(home, 'app');
mkdirSync(join(home, '.openchatcut'), { recursive: true });
mkdirSync(downloads);
mkdirSync(join(home, '.config'));
writeFileSync(join(home, '.config/user-dirs.dirs'), 'XDG_DOWNLOAD_DIR="$HOME/Downloads"\n'); // Linux asks this file.
const bundle = { bundle: true, platform: 'node', packages: 'external', logLevel: 'error' } as const;
await build({ ...bundle, entryPoints: ['desktop/main.ts'], format: 'esm', outfile: join(program, 'desktop-dist/main.mjs') });
await build({ ...bundle, entryPoints: ['desktop/preload.ts'], format: 'cjs', outfile: join(program, 'desktop-dist/preload.cjs') });
symlinkSync(join(import.meta.dirname, '../node_modules'), join(program, 'node_modules'));
symlinkSync(dist, join(program, 'dist'));
const probes = [createSocketServer().listen(0, '127.0.0.1'), createSocketServer().listen(0, '127.0.0.1')];
await Promise.all(probes.map((probe) => once(probe, 'listening')));
const [appPort, debugPort] = probes.map((probe) => (probe.address() as AddressInfo).port) as [number, number];
await Promise.all(probes.map((probe) => once(probe.close(), 'close')));
writeFileSync(join(home, '.openchatcut/mcp-port'), String(appPort)); // Or it takes the port of an app that somebody uses.
const app = spawn(electron, [
  ...ELECTRON_FLAGS, `--remote-debugging-port=${debugPort}`, `--user-data-dir=${join(home, 'profile')}`, join(program, 'desktop-dist/main.mjs'), '--handheld', '--lang=en-US',
], {
  cwd: program, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' },
});
let log = '';
for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-4_000); });
let isDone = false;
app.once('exit', (code, signal) => { if (!isDone) assert.fail(`The app ended with ${code ?? signal}.`); });
process.prependListener('exit', (code) => {
  if (code) console.error(`The app said:\n${log}`);
  app.kill('SIGKILL');
});

interface Target { readonly type: string; readonly url: string; readonly webSocketDebuggerUrl: string }
const targets = async () => ((await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) => response.json(), () => [])) as Target[]).filter(({ type }) => type === 'page');
const appOrigin = `http://127.0.0.1:${appPort}`;

/** The window with a page of this address, with a controller in its hands. */
async function windowAt(origin: string): Promise<HandheldPage> {
  let target: Target | undefined;
  await until(async () => !!(target = (await targets()).find(({ url }) => url.startsWith(origin))), async () => `No window at ${origin}, but at ${(await targets()).map(({ url }) => url).join()}`, 60);
  const socket = new WebSocket(target!.webSocketDebuggerUrl);
  await once(socket, 'open');
  const answers = new Map<number, (value: unknown) => void>();
  const listeners = new Map<string, (params: unknown) => void>();
  socket.addEventListener('message', ({ data }) => {
    const { id, method, params, result, error } = JSON.parse(String(data));
    if (id === undefined) listeners.get(method)?.(params);
    else answers.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
  });
  let calls = 0;
  const send = (method: string, params: object = {}) => new Promise<unknown>((resolve) => {
    answers.set(calls += 1, resolve);
    socket.send(JSON.stringify({ id: calls, method, params }));
  });
  const page = {
    _client: () => ({ send: async (method: string, params?: object) => ({ value: await send(method, params) }), on: (event: string, listener: () => void) => { listeners.set(event, listener); } }),
    async evaluate(expression: string) {
      // Chromium takes a press on a real controller for a gesture too, and without one it opens no picker.
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }) as { result: { value: unknown }; exceptionDetails?: { exception?: { description?: string } } };
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description);
      return result.value;
    },
  };
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }); // There is no screen, so no window is in front.
  const window = await handheldPage(page as never, origin, { pad: true, log: () => log });
  await window.until(`document.readyState === 'complete'`, `the page at ${origin}`);
  await window.run(FAKE_PAD); // The page was there before this test.
  await window.run('fakePad.plug()');
  return window;
}

const shoot = (window: HandheldPage, name: string) => window.shoot(process.env.HH_SHOTS, `journey-${name}`);
const main = await windowAt(appOrigin);
const list = `document.body.innerText.includes('New Project')`;
await main.until(list, 'the projects of the device', 60);
const device = padHands(main);
let latest = main;
try {
  await device.choose('Connect to a server');
  await device.type(address);
  await device.closeKeyboard();
  await device.choose('Connect', '[role=dialog]');
  await main.until(`document.querySelector('[role=dialog]')?.innerText.includes('${new X509Certificate(root).fingerprint256}')`, 'the fingerprint that the server prints');
  await shoot(main, 'certificate');
  await device.choose('Trust this server', '[role=dialog]');
  step('trusted the server');

  const server = latest = await windowAt(address);
  await server.until(`location.search === '?ui=handheld' && document.querySelector('#login')`, 'the login page');
  const press = (button: PadButton) => server.press(button);
  const write = (text: string) => typeWithPad(text, press, (letter) => server.run(`(${wayToKey})(${JSON.stringify(letter)})`));
  await server.run('fakePad.polls(2)'); // What is held when the page first looks has to be let go first.
  await press('a');
  await write('ana');
  await press('menu');
  await write(PASSWORD);
  await shoot(server, 'login');
  await press('menu').catch(() => undefined); // The page goes before it could answer.
  await server.until(list, 'the projects of the server', 60);
  await server.until(`Math.abs(innerWidth - 1280) < 4`, 'the size of the layout');
  await shoot(server, 'projects');
  step('logged in');

  const hands = padHands(server);
  await hands.choose('New Project');
  await server.until(`document.querySelector('.hh-timeline')`, 'the editor', 60);
  const answer = await server.answerPicker([video]);
  await hands.choose('Drop media here');
  await answer();
  await server.until(`document.querySelector('[data-timeline-clip]')`, 'the clip', 60);
  await hands.jogTo(1);
  await hands.split();
  await server.until(`document.querySelectorAll('[data-timeline-clip]').length === 2`, 'the cut');
  await shoot(server, 'editor');
  const name = await server.run<string>(`document.querySelector('.hh-title').innerText`);
  await hands.choose('Export', '.hh-topbar');
  await hands.choose('480p', '.cc-export-panel');
  await hands.choose('Export video', '.cc-export-panel');
  const film = join(downloads, `${name}.mp4`);
  await until(() => existsSync(film), () => 'No film in Downloads.', 40);
  await server.press('b');
  await until(async () => /^2/.test((await probeMediaFile(film).catch(() => undefined) as { format: { duration: string } } | undefined)?.format.duration ?? ''), () => 'The film is not whole.');
  step('cut and exported, into Downloads');

  await hands.choose('Menu', '.hh-topbar');
  await shoot(server, 'menu');
  void hands.choose('Back to the app', '.hh-sheet-menu'); // The page is gone before it could answer.
  await until(async () => (await targets()).length === 1, () => 'The window of the server is still there.');
  assert(await main.run(list) && !await main.run(`document.body.innerText.includes('${name}')`), 'the device has its own projects');
  step('came back to the app');

  // The next time there is nothing to ask, and nothing to log in to.
  await device.choose('Connect to a server');
  await device.choose('Connect', '[role=dialog]');
  const again = await windowAt(`${address}/?ui=handheld`);
  await again.until(`document.body.innerText.includes('${name}')`, 'the project on the server', 60);
  step('found the project again');
} catch (error) {
  await shoot(latest, 'failed');
  throw error;
}

isDone = true;
const closed = once(app, 'exit');
app.kill('SIGTERM');
await closed;
accounts.close();
await service.stop();
proxy.close();
proxy.closeAllConnections();
console.log('server-journey.verify: the way from the app to a server and back, with only a controller');
process.exit();
