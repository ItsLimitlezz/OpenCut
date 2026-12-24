// The handheld layout of the real app in headless Chrome, at the screen sizes of
// the ROG Ally and the Steam Deck. The app runs with a throwaway home folder.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser, type HeadlessBrowser } from '@remotion/renderer';
import { SHEET_TABS } from './sheets/sheets';

const root = fileURLToPath(new URL('../../', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'occ-hh-shell-'));
const port = await new Promise<number>((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port: free } = probe.address() as { port: number };
    probe.close(() => resolve(free));
  });
});
const origin = `http://127.0.0.1:${port}`;
let log = '';
const app = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--config', 'config/vite.config.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
  cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, LANG: 'C.UTF-8', BROWSER: 'none', AGENT_IMPORT_ROOTS: home },
});
for (const stream of [app.stdout, app.stderr]) stream.on('data', (chunk: Buffer) => { log = (log + chunk).slice(-4000); });

const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
/** Text and targets that are too small for a 7-inch screen, in px of the 1280 px canvas. Timeline lanes belong to the timeline's own tests. */
const TOO_SMALL = `(() => {
  const scale = Math.max(1, innerWidth / 1280), content = '.cc-preview-canvas, .hh-timeline-row, .cc-timeline-scroll, svg, option, script, style', found = [];
  const shown = (e) => { const r = e.getBoundingClientRect(); return e.checkVisibility({ visibilityProperty: true }) && r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight ? r : null; };
  const name = (e) => e.tagName + ' ' + (e.getAttribute('aria-label') || e.textContent || e.className).trim().slice(0, 30);
  for (const e of document.querySelectorAll('body *')) {
    if (e.closest(content) || !shown(e)) continue;
    const text = [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
    const size = parseFloat(getComputedStyle(e).fontSize) * (e.currentCSSZoom ?? 1) / scale;
    // Badges on top of a thumbnail may be a step smaller.
    if (text && size < 12.99) found.push('text ' + size.toFixed(1) + ' ' + name(e));
    if (!e.matches('button, select, summary, input:not([type=checkbox], [type=radio], [type=hidden])')) continue;
    const r = e.getBoundingClientRect();
    if (r.width / scale < 43.5 || r.height / scale < 43.5) found.push('target ' + Math.round(r.width / scale) + 'x' + Math.round(r.height / scale) + ' ' + name(e));
  }
  return found;
})()`;
const SHEETS = `[...document.querySelectorAll('.hh-sheet')].filter((e) => e.checkVisibility()).map((e) => e.dataset.hhSheet ?? 'menu')`;
const OUTSIDE = `[...document.querySelectorAll('.hh-topbar, .hh-topbar button, .hh-transport, .hh-hints, .hh-sheet, .hh-viewer')].filter((e) => e.checkVisibility()).filter((e) => {
  const r = e.getBoundingClientRect(); return r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1;
}).map((e) => e.className + ' ' + (e.getAttribute('aria-label') ?? ''))`;

/** Whether a finger in the middle of the element lands on it. */
const reachable = (selector: string) => `(() => {
  const e = document.querySelector('${selector}'), r = e.getBoundingClientRect();
  return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) && r.bottom <= innerHeight;
})()`;

let browser: HeadlessBrowser | undefined;
try {
  browser = await openBrowser('chrome', { logLevel: 'error' });
  const page = await browser.newPage({
    context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
  });
  // Remotion types only the CDP commands it uses itself.
  const client = page._client();
  const cdp = { send: client.send.bind(client) as unknown as (method: string, params: object) => Promise<{ value: { data: string } }> };
  const run = <T>(source: string): Promise<T> => (page.evaluate as unknown as (source: string) => Promise<T>).call(page, source);
  const until = async (source: string, what: string, seconds = 20) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(100)) {
      // A page that is still navigating has no context to evaluate in.
      if (await run<boolean>(`!!(${source})`).catch(() => false)) return;
    }
    assert.fail(`timed out waiting for ${what}\n${log}`);
  };
  const open = (path: string) => cdp.send('Page.navigate', { url: `${origin}${path}` });
  const resize = (width: number, height: number) =>
    cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const click = async (selector: string) => { await run(`document.querySelector(${JSON.stringify(selector)}).click()`); await wait(250); };
  const press = async (button: string) => {
    await run(`import('/src/handheld/padRouter.ts').then((pad) => pad.routePadEvent({ kind: 'press', button: '${button}' }))`);
    await wait(250);
  };
  const shoot = async (name: string) => {
    if (!process.env.HH_SHOTS) return;
    const { value } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(process.env.HH_SHOTS, `${name}.png`), Buffer.from(value.data, 'base64'));
  };

  for (const end = Date.now() + 120_000; ; await wait(250)) {
    if (await fetch(origin).then((response) => response.ok, () => false)) break;
    assert.ok(Date.now() < end && app.exitCode === null, `the app did not start\n${log}`);
  }
  await resize(1280, 720);

  // ── Desktop mode is untouched ──
  await open('/');
  await until(`document.querySelector('.cc-window-titlebar')`, 'the project list', 120);
  const project = await run<string>(`(async () => {
    localStorage.setItem('cc.locale', 'en');
    const store = await import('/src/persist/projectStore.ts');
    const { INITIAL } = await import('/src/editor/initial.ts');
    return (await store.createProject('Handheld', store.docFromTimeline(INITIAL))).id;
  })()`);
  const editor = `#/editor/${project}`;
  await open(`/?desktop${editor}`);
  await until(`document.querySelector('.cc-topbar') && document.querySelector('.cc-timeline')`, 'the desktop editor', 120);
  assert.deepEqual(await run(`({ mode: document.documentElement.dataset.ccUi ?? null, scale: document.documentElement.style.getPropertyValue('--hh-scale'),
    parts: document.querySelectorAll('[class*="hh-"]').length,
    styles: [...document.styleSheets].some((sheet) => [...sheet.cssRules].some((rule) => rule.cssText.includes('hh-'))) })`),
  { mode: null, scale: '', parts: 0, styles: false }, 'the desktop editor loads nothing of the handheld one');
  assert.equal(await run(`!!document.querySelector('[data-tip="Switch to handheld layout"]')`), false, 'nor offers it on a machine without touch or a controller');
  await run(`window.dispatchEvent(new Event('gamepadconnected'))`);
  await until(`document.querySelector('[data-tip="Switch to handheld layout"]')`, 'the switch once a controller is there');

  // ── One panel at a time ──
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await open(`/?ui=handheld${editor}`);
  await until(`document.querySelector('.hh-topbar') && document.querySelector('.hh-timeline-row') && document.querySelector('.cc-preview-canvas')`, 'the handheld editor', 120);
  await run(`window.agentNode = document.querySelector('.hh-agent'); true`);
  assert.deepEqual(await run(SHEETS), []);
  for (const { id } of SHEET_TABS) {
    await click(`[data-hh-tab="${id}"]`);
    assert.deepEqual(await run(SHEETS), [id], `${id} replaces the panel before it`);
  }
  assert.equal(await run(`document.querySelectorAll('.cc-preview-canvas').length`), 1);
  await click('[data-hh-tab="agent"]');
  assert.deepEqual(await run(SHEETS), [], 'the button of an open panel closes it');
  assert.equal(await run(`!!document.querySelector('.hh-agent > .cc-chat-panel') && document.querySelector('.hh-agent') === window.agentNode`), true, 'the agent keeps running out of sight');

  // ── The same with the controller ──
  for (const [button, sheets] of [['menu', ['menu']], ['rb', ['media']], ['rb', ['transcript']], ['lb', ['media']], ['lb', ['agent']], ['b', []]] as const) {
    await press(button);
    assert.deepEqual(await run(SHEETS), sheets, `after ${button}`);
  }
  await press('view');
  assert.equal(await run(`document.querySelectorAll('.hh-quick button').length`), 12, 'View opens the quick menu');
  await click('.hh-quick button:nth-child(9)');
  assert.deepEqual(await run(`[${SHEETS}, document.querySelector('.hh-quick')]`), [['media'], null], 'choosing from it closes it');

  // ── Search, and the full timeline in place of the small one ──
  await press('menu');
  await run(`(() => {
    const input = document.querySelector('.hh-search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'full timel');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(200);
  assert.deepEqual(await run(`[...document.querySelectorAll('.hh-menu-body .hh-row')].map((row) => row.textContent)`), ['Full timeline']);
  await click('.hh-menu-body .hh-row');
  assert.deepEqual(await run(SHEETS), ['timeline']);
  assert.equal(await run(`document.querySelectorAll('.cc-timeline').length`), 1, 'the two timelines are never up together');
  assert.equal(await run(`document.querySelectorAll('.hh-timeline-row').length`), 0);
  await press('b');

  // ── Sizes ──
  for (const [width, height] of [[1920, 1080], [1536, 864], [1280, 720], [1280, 800]] as const) {
    await resize(width, height);
    await wait(300);
    for (const id of [null, ...SHEET_TABS.map((tab) => tab.id), 'menu', 'export', 'files']) {
      if (id === 'files') { await click('[data-hh-tab="media"]'); await click('.hh-sheet-head .hh-primary'); }
      else if (id) await click(`[data-hh-tab="${id}"]`);
      if (id === 'export') await until(`document.querySelector('.cc-export-panel')`, 'the export dialog');
      const at = `${id ?? 'editor'} at ${width}x${height}`;
      await shoot(`${width}x${height}-${id ?? 'editor'}`);
      assert.deepEqual(await run(`[document.documentElement.scrollWidth, document.documentElement.scrollHeight]`), [width, height], `${at} fits the screen`);
      assert.deepEqual(await run(OUTSIDE), [], `${at}: nothing is cut off`);
      assert.deepEqual(await run(TOO_SMALL), [], `${at}: readable and tappable`);
      if (id === 'export') {
        assert.equal(await run(reachable('.cc-export-cta')), true, `${at}: the export button stays on the screen`);
        await press('b');
      }
      if (id === 'files') { await click('.hh-files .hh-sheet-head > button:last-child'); await press('b'); }
    }
  }
  console.log('handheld shell in Chrome: ok');
} finally {
  await browser?.close({ silent: true });
  // The app starts helpers of its own, so its whole group has to stop.
  try { process.kill(-app.pid!, 'SIGTERM'); } catch { /* already gone */ }
  if (app.exitCode === null && app.signalCode === null) await new Promise((resolve) => { app.once('exit', resolve); });
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
