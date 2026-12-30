// The real app in headless Chrome for the handheld tests: a server with a
// throwaway home folder, a page, and a controller and fingers to use it with.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBrowser, openBrowser } from '@remotion/renderer';
import type { PadButton } from './gamepad/stepPad';

export const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof openBrowser>>['newPage']>>;

export interface Point { x: number; y: number; id?: number }

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

/** A controller the page can read. A press lasts exactly one poll, so a busy machine cannot stretch it into a repeat. */
export const FAKE_PAD = `(() => {
  const BUTTONS = ['a','b','x','y','lb','rb','lt','rt','view','menu','ls','rs','up','down','left','right'];
  const idle = () => ({ index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: BUTTONS.map(() => ({ pressed: false, value: 0 })) });
  const waiting = [];
  let pads = [idle()];
  navigator.getGamepads = () => { for (const done of waiting.splice(0)) done(); return pads; };
  const polls = (count) => new Promise((resolve) => { const next = () => (count-- > 0 ? waiting.push(next) : resolve()); next(); });
  window.fakePad = {
    polls,
    press: async (name) => { fakePad.hold(name); await polls(1); fakePad.letGo(); await polls(1); },
    hold: (name, value = 1) => { const pad = idle(); pad.buttons[BUTTONS.indexOf(name)] = { pressed: value > 0.5, value }; pads = [pad]; },
    axes: (...axes) => { pads = [{ ...idle(), axes }]; },
    letGo: () => { pads = [idle()]; },
    unplug: () => { pads = []; dispatchEvent(new Event('gamepaddisconnected')); },
    plug: () => { pads = [idle()]; dispatchEvent(new Event('gamepadconnected')); },
  };
})()`;

/**
 * Chrome drops its requests when any network interface of the machine comes or goes (a container starts), and an app that
 * misses one module never starts. So its code is fetched out here, and the questions about a running export, which ends
 * with the first one that gets no answer.
 */
export async function fetchCodeFor(page: Page, origin: string): Promise<void> {
  const client = page._client();
  const send = client.send.bind(client) as unknown as (method: string, params: object) => Promise<unknown>;
  // A busy Vite lets idle connections go just as they are used again.
  const pull = async (url: string, headers: Record<string, string>, tries = 10): Promise<Response> =>
    fetch(url, { headers }).catch(async (error) => { if (tries === 0) throw error; await wait(100); return pull(url, headers, tries - 1); });
  const answer = async ({ requestId, request }: { requestId: string; request: { url: string; headers: Record<string, string> } }) => {
    const response = await pull(request.url, request.headers);
    await send('Fetch.fulfillRequest', {
      requestId, responseCode: response.status,
      responseHeaders: ['content-type', 'cache-control', 'etag'].flatMap((name) => { const value = response.headers.get(name); return value ? [{ name, value }] : []; }),
      body: Buffer.from(await response.arrayBuffer()).toString('base64'),
    });
  };
  // In a few lanes: neither Vite nor Remotion's browser takes a thousand modules at once.
  const lanes = Array.from({ length: 16 }, () => Promise.resolve());
  let turn = 0;
  client.on('Fetch.requestPaused', ((event: Parameters<typeof answer>[0]) => {
    const lane = turn++ % lanes.length;
    lanes[lane] = lanes[lane]!.then(() => answer(event)).catch(() => undefined); // The page went elsewhere.
  }) as never);
  await send('Fetch.enable', { patterns: [
    ...['Document', 'Script', 'Stylesheet'].map((resourceType) => ({ urlPattern: `${origin}/*`, resourceType })),
    { urlPattern: `${origin}/export/job/*` },
  ] });
}

export type HandheldPage = Awaited<ReturnType<typeof handheldPage>>;

/** A page of `origin`, and the ways to look at it and to use it. `pad` gives it a controller from its first moment. */
export async function handheldPage(page: Page, origin: string, { pad = false, log = () => '' }: { pad?: boolean; log?: () => string } = {}) {
  // Remotion types only the CDP commands it uses itself.
  const client = page._client();
  const cdp = { send: client.send.bind(client) as unknown as (method: string, params: object) => Promise<{ value: { data: string } }> };
  const run = <T>(source: string): Promise<T> => (page.evaluate as unknown as (source: string) => Promise<T>).call(page, source);
  // An open dialog of the browser would stop every answer of the page.
  client.on('Page.javascriptDialogOpening', () => { void cdp.send('Page.handleJavaScriptDialog', { accept: true }); });
  const until = async (source: string, what: string, seconds = 20) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(100)) {
      // A page that is still navigating has no context to evaluate in.
      if (await run<boolean>(`(async () => !!(${source}))()`).catch(() => false)) return;
    }
    assert.fail(`timed out waiting for ${what}\n${log()}`);
  };
  const touch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', points: readonly Point[]): Promise<void> => {
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, index) => ({ id: index, ...point })) });
  };
  if (pad) await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_PAD });
  return {
    cdp, run, until, touch,
    open: (path: string) => cdp.send('Page.navigate', { url: `${origin}${path}` }),
    resize: (width: number, height: number) =>
      cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    /** Several buttons one after the other, each seen by the page before the next. */
    async press(...buttons: PadButton[]) {
      for (const button of buttons) {
        await run(`fakePad.press('${button}')`);
        await wait(40);
      }
    },
    async drag(from: readonly Point[], to: readonly Point[], { rest = 120, steps = 8 } = {}) {
      await touch('touchStart', from);
      for (let step = 1; step <= steps; step += 1) {
        await touch('touchMove', from.map((point, index) => ({
          x: point.x + ((to[index]!.x - point.x) * step) / steps, y: point.y + ((to[index]!.y - point.y) * step) / steps,
        })));
        await wait(16);
      }
      await wait(rest);
      await touch('touchEnd', []);
      await wait(80);
    },
    /** Take the place of the system's file picker, once: whatever asks for files next gets these. */
    async answerPicker(files: readonly string[]) {
      await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const asked = new Promise<{ backendNodeId: number }>((resolve) => { client.on('Page.fileChooserOpened', resolve as never); });
      return async () => {
        const chooser = await Promise.race([asked, wait(20_000)]);
        assert.ok(chooser, 'nothing asks for files');
        await cdp.send('DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId });
        await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
      };
    },
    async shoot(folder: string | undefined, name: string) {
      if (!folder) return;
      const { value } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(join(folder, `${name}.png`), Buffer.from(value.data, 'base64'));
    },
  };
}

/** Text and targets in there that are too small for a 7-inch screen, in px of the 1280 px canvas. */
export const tooSmall = (within: string): string => `(() => {
  const scale = Math.max(1, innerWidth / 1280), found = [];
  for (const e of document.querySelectorAll('${within} *')) {
    const r = (e.closest('label') ?? e).getBoundingClientRect();
    if (!e.checkVisibility() || r.width < 2) continue;
    if ([...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && parseFloat(getComputedStyle(e).fontSize) * e.currentCSSZoom / scale < 12.99) found.push('text ' + e.textContent);
    if (e.matches('button, input, select') && (r.width / scale < 43.5 || r.height / scale < 43.5)) found.push('target ' + r.width + 'x' + r.height + ' ' + (e.textContent || e.value));
    if (r.right > innerWidth || r.left < 0 || r.bottom > innerHeight) found.push('outside ' + e.textContent);
  }
  return found;
})()`;

/** A program that starts the browser with more flags than Remotion knows. */
async function browserWith(flags: readonly string[], folder: string): Promise<string> {
  const found = await ensureBrowser({ browserExecutable: process.env.CC_BROWSER_EXECUTABLE || null, logLevel: 'error' });
  assert('path' in found, 'no browser');
  const launcher = join(folder, 'browser.sh');
  writeFileSync(launcher, `#!/bin/sh\nexec '${found.path}' ${flags.map((flag) => `'${flag}'`).join(' ')} "$@"\n`, { mode: 0o755 });
  return launcher;
}

export async function startHandheldApp({ env = {}, pad = false, browserFlags = [], server = ['node_modules/vite/bin/vite.js', '--config', 'config/vite.config.ts'] }: {
  env?: Record<string, string>;
  /** Give the page a controller from its first moment. */
  pad?: boolean;
  browserFlags?: readonly string[];
  server?: readonly string[];
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'occ-hh-app-'));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let log = '';
  const app = spawn(process.execPath, [...server, '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    // Not the whole PATH: an installed Codex or Claude would take over as the agent.
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, USERPROFILE: home, TMPDIR: home, LANG: 'C.UTF-8', BROWSER: 'none', VITE_CONFIG_NATIVE_IGNORE_WARNING: 'true', AGENT_IMPORT_ROOTS: home,
      // Or it would use the checkout's own media folder and settings, keys included.
      OPENCHATCUT_DATA_DIR: join(home, 'data'), OPENCHATCUT_SETTINGS_FILE: join(home, 'settings.env'), ...env },
  });
  for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk: Buffer) => { log = (log + chunk).slice(-4000); });
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  const close = async () => {
    await browser?.close({ silent: true });
    // The app starts helpers of its own, so its whole group has to stop.
    try { process.kill(-app.pid!, 'SIGTERM'); } catch { /* already gone */ }
    if (app.exitCode === null && app.signalCode === null) await new Promise((resolve) => { app.once('exit', resolve); });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    browser = await openBrowser('chrome', { logLevel: 'error', ...(browserFlags.length && { browserExecutable: await browserWith(browserFlags, home) }) });
    const page = await browser.newPage({
      context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
    });
    await fetchCodeFor(page, origin);
    const use = await handheldPage(page, origin, { pad, log: () => log });

    for (const end = Date.now() + 120_000; ; await wait(250)) {
      if (await fetch(origin).then((response) => response.ok, () => false)) break;
      assert.ok(Date.now() < end && app.exitCode === null, `the app did not start\n${log}`);
    }
    return { ...use, home, origin, close };
  } catch (error) {
    await close();
    throw error;
  }
}
