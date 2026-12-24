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
/** Text and targets that are too small for a 7-inch screen, in px of the 1280 px canvas. The timeline packages size the lanes. */
const TOO_SMALL = `(() => {
  const scale = Math.max(1, innerWidth / 1280), content = '.cc-preview-canvas, .hh-timeline-row, .cc-timeline > :not(.cc-timeline-toolbar), svg, option, script, style', found = [];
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

const HINTS = `[...document.querySelectorAll('.hh-hint')].map((hint) => hint.lastChild.data)`;
/** Which of the heavy parts render when \`selector\` is clicked. React replaces the child of a component that rendered. */
const rendersOn = (selector: string) => `(async () => {
  const container = document.getElementById('root'), key = Object.keys(container).find((name) => name.startsWith('__reactContainer'));
  const children = () => {
    const found = {}, visit = (fiber) => {
      for (; fiber; fiber = fiber.sibling) {
        const name = (fiber.type?.type ?? fiber.type)?.name;
        if (['ChatPanel', 'PreviewPanel', 'HandheldTimeline', 'LibraryPanel'].includes(name)) found[name] = fiber.child?.tag === 0 && fiber.child.type?.name === name ? fiber.child.child : fiber.child;
        else visit(fiber.child);
      }
    };
    visit(container[key].stateNode.current.child);
    return found;
  };
  const before = children();
  document.querySelector('${selector}').click();
  await null;
  const after = children();
  return Object.keys(before).map((name) => name + (before[name] === after[name] ? '' : ' rendered')).sort();
})()`;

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
  // The browser announced the controller on the project list, before this top bar existed.
  await run(`(location.hash = '#/', navigator.getGamepads = () => [{ connected: true }], true)`);
  await until(`!document.querySelector('.cc-topbar')`, 'the project list');
  await run(`(location.hash = '${editor}', true)`);
  await until(`document.querySelector('[data-tip="Switch to handheld layout"]')`, 'the switch for a controller that was there first');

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

  // ── Opening a panel leaves the rest alone: on a long timeline rendering it all takes seconds ──
  await click('[data-hh-tab="media"]');
  await click('[data-hh-tab="media"]');
  const idle = ['ChatPanel', 'HandheldTimeline', 'LibraryPanel', 'PreviewPanel'];
  for (const id of ['menu', 'inspector', 'mixer', 'mixer']) assert.deepEqual(await run(rendersOn(`[data-hh-tab="${id}"]`)), idle, `${id} opens by itself`);

  // ── The same with the controller ──
  for (const [button, sheets] of [['menu', ['menu']], ['rb', ['media']], ['rb', ['transcript']], ['lb', ['media']], ['lb', ['agent']], ['b', []]] as const) {
    await press(button);
    assert.deepEqual(await run(SHEETS), sheets, `after ${button}`);
  }
  await press('view');
  assert.equal(await run(`document.querySelectorAll('.hh-quick button').length`), 12, 'View opens the quick menu');
  await click('.hh-quick button:nth-child(9)');
  assert.deepEqual(await run(`[${SHEETS}, document.querySelector('.hh-quick')]`), [['media'], null], 'choosing from it closes it');

  // ── The buttons belong to what has the focus, and the hints say so ──
  await press('b');
  await click('[aria-label="Trim clip end"]');
  assert.deepEqual((await run<string[]>(HINTS)).slice(0, 2), ['Trim 1 frame', 'Apply']);
  await click('[data-hh-tab="mixer"]');
  assert.ok((await run<string[]>(HINTS)).includes('Switch panel'), 'a panel opened during a trim takes the buttons');
  await press('b');
  assert.deepEqual(await run(SHEETS), [], 'so B closes it');
  assert.equal((await run<string[]>(HINTS))[1], 'Apply', 'and the trim is still there');
  await press('b');
  assert.equal((await run<string[]>(HINTS))[1], 'Play/pause');
  await press('view');
  assert.deepEqual(await run(HINTS), ['Select', 'Back', 'Scroll', 'Play/pause'], 'under a menu nothing else works');
  await click('.hh-scrim');

  // ── The clip menu opens for the selected clip, whatever button has the focus ──
  await click('[data-hh-tab="inspector"]');
  // The trim may have selected one already.
  await run(`document.querySelector('[data-hh-sheet="inspector"] .hh-empty button')?.click()`);
  await wait(250);
  await press('b');
  await run(`document.querySelector('.hh-title').focus()`);
  await press('rs');
  assert.equal(await run(`[...document.querySelectorAll('.hh-workspace > div button')].some((button) => button.textContent.startsWith('Copy effects'))`), true);
  await run(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await until(`${HINTS}[1] === 'Play/pause'`, 'the clip menu to close');

  // ── A folder outside the allowed ones is no dead end ──
  await click('[data-hh-tab="media"]');
  await click('.hh-sheet-head .hh-primary');
  await until(`document.querySelector('.hh-crumbs button')`, 'the first folder');
  const allowed = await run<string>(`document.querySelector('.hh-crumbs').textContent`);
  await click('[aria-label="Parent folder"]');
  await until(`document.querySelector('.hh-files [role="alert"]')`, 'the refusal');
  assert.match(await run(`document.querySelector('.hh-files [role="alert"]').textContent`), /^This folder is outside the allowed folders/);
  assert.equal(await run(`document.querySelector('.hh-crumbs').textContent`), allowed, 'the way back is still in the path');
  await click('.hh-crumbs button:last-child');
  await until(`!document.querySelector('.hh-files [role="alert"]')`, 'the allowed folder again');
  await click('.hh-files .hh-sheet-head > button:last-child');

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
    for (const id of [null, ...SHEET_TABS.map((tab) => tab.id), 'menu', 'timeline', 'quick', 'export', 'files']) {
      if (id === 'files') { await click('[data-hh-tab="media"]'); await click('.hh-sheet-head .hh-primary'); }
      else if (id === 'timeline') {
        // From the menu, which is still open.
        await run(`[...document.querySelectorAll('.hh-row')].find((row) => row.textContent === 'Full timeline').click()`);
        await wait(300);
      } else if (id === 'quick') await press('view');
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
      if (id === 'timeline') await press('b');
      if (id === 'quick') await click('.hh-scrim');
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
