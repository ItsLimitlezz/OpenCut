// The input system in a real browser: focus, overlays, dialogs, the on-screen
// keyboard and echoes, driven by a fake pad and by real key and touch events.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { openBrowser, type HeadlessBrowser } from '@remotion/renderer';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./inputHarness.verify.entry.tsx', import.meta.url))],
  bundle: true, write: false, outdir: 'out', format: 'esm', jsx: 'automatic', logLevel: 'error',
  external: ['/fonts/*'], define: { 'import.meta.env': '{}' },
});
const file = (extension: string) => bundle.outputFiles.find((output) => output.path.endsWith(extension))!.contents;
const server = createServer((request, response) => {
  const [type, body] = request.url === '/app.js' ? ['text/javascript', file('.js')]
    : request.url === '/app.css' ? ['text/css', file('.css')]
      : ['text/html; charset=utf-8', `<!doctype html><link rel="stylesheet" href="/app.css">
<style>body{margin:20px;background:#111;color:#eee}</style><div id="root"></div>
<script>
  localStorage.setItem('cc.locale', localStorage.getItem('cc.locale') ?? 'zh');
  window.pads = [];
  let onPoll = [];
  navigator.getGamepads = () => { for (const done of onPoll.splice(0)) done(); return window.pads; };
  // Presses last exactly one poll, so a busy machine cannot stretch one into a repeat.
  window.polled = () => new Promise((resolve) => onPoll.push(resolve));
  // Keys come from outside the page; stopping its clock keeps the trip out of the echo window.
  const realNow = performance.now.bind(performance);
  let stopped = null;
  performance.now = () => stopped ?? realNow();
  window.stopClock = (stop) => { stopped = stop ? realNow() : null; };
  const idle = () => ({ index: 0, connected: true, mapping: 'standard', axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) });
  window.frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
  window.connectPad = async () => { window.pads = [idle()]; dispatchEvent(new Event('gamepadconnected')); await frames(); };
  const BUTTONS = ['a','b','x','y','lb','rb','lt','rt','view','menu','ls','rs','up','down','left','right'];
  window.hold = (name) => { const pad = idle(); pad.buttons[BUTTONS.indexOf(name)] = { pressed: true, value: 1 }; window.pads = [pad]; };
  window.letGo = () => { window.pads = [idle()]; };
  window.axes = (...axes) => { window.pads = [{ ...idle(), axes }]; };
  window.press = async (...names) => { for (const name of names) { hold(name); await polled(); letGo(); await polled(); await frames(); } };
</script><script type="module" src="/app.js"></script>`];
  response.writeHead(200, { 'Content-Type': type as string });
  response.end(body);
});
await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const address = server.address();
assert.ok(address && typeof address !== 'string');

let browser: HeadlessBrowser | undefined;
try {
  browser = await openBrowser('chrome', { logLevel: 'error' });
  const page = await browser.newPage({
    context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
  });
  await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });
  const open = () => page.goto({ url: `http://127.0.0.1:${address.port}/`, timeout: 30_000 });
  await open();
  const evaluate = <T = unknown>(source: string): Promise<T> =>
    (page.evaluate as unknown as (this: typeof page, source: string) => Promise<T>).call(page, `(async () => { ${source} })()`);
  const cdp = page._client() as unknown as { send(method: string, params: object): Promise<unknown> };
  const focus = () => evaluate<string>('return document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName');
  const log = () => evaluate<string[]>('return harness.log.splice(0)');
  const press = (...names: string[]) => evaluate(`await press(...${JSON.stringify(names)}); await new Promise((r) => setTimeout(r, 30)); await frames();`);
  const exists = (selector: string) => evaluate<boolean>(`return !!document.querySelector(${JSON.stringify(selector)})`);
  const value = (selector: string) => evaluate<string>(`return document.querySelector(${JSON.stringify(selector)}).value`);
  const focusOn = (id: string) => evaluate(`document.getElementById('${id}').focus(); await frames();`);
  const tap = async (selector: string): Promise<void> => {
    const at = await evaluate<{ x: number; y: number }>(
      `const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }`);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await evaluate('await new Promise((r) => setTimeout(r, 60)); await frames();');
  };
  const oskKey = (label: string) => `.hh-osk-key[aria-label=${JSON.stringify(label)}]`;
  const undersized = () => evaluate<string[]>(`return [...document.querySelectorAll('.hh-osk button,.hh-dialog button,.hh-dialog input,.hh-remap button')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44; }).map((el) => el.outerHTML)`);

  // Focus
  await evaluate('await connectPad()');
  assert.equal(await focus(), 'first', 'the main view starts with focus on its first control');
  await press('right');
  assert.equal(await focus(), 'second');
  const ring = await evaluate<string[]>(`const el = document.querySelector('[data-hh-focus]'); return [el.id, getComputedStyle(el).outlineStyle, String(document.querySelectorAll('[data-hh-focus]').length)]`);
  assert.deepEqual(ring, ['second', 'solid', '1'], 'exactly the focused control shows the ring');
  await press('a');
  assert.deepEqual(await log(), ['second'], 'A clicks once, and the editor never sees an Enter to split on');
  await press('down', 'left', 'left', 'left', 'left', 'down', 'down');
  assert.match(await focus(), /^item\d$/);
  await press('down', 'down', 'down', 'down');
  assert.equal(await evaluate(`const r = document.activeElement.getBoundingClientRect(), l = document.getElementById('list').getBoundingClientRect(); return r.top >= l.top - 1 && r.bottom <= l.bottom + 1`), true, 'a list scrolls along with focus');
  await focusOn('below');
  await evaluate(`document.getElementById('list').scrollTop = 0`);
  await press('up');
  assert.match(await focus(), /^item[012]$/, 'coming from outside, only the visible part of a list counts');
  await evaluate(`document.activeElement.remove(); await frames();`);
  await press('down');
  assert.notEqual(await focus(), 'BODY', 'focus survives losing its element');

  await focusOn('field0');
  await press('down', 'down');
  assert.equal(await focus(), 'field2', 'all of a form comes before the button under it, however far apart its fields are');
  await press('down');
  assert.equal(await focus(), 'footer');
  await press('right');
  assert.equal(await focus(), 'far', 'an item cut off by its list is only where it shows, not in the row below');
  await focusOn('busy');
  await press('a');
  await evaluate('await new Promise((r) => setTimeout(r, 300)); await frames();');
  assert.equal(await focus(), 'beside', 'a button that is busy after its press hands focus to the nearest control');
  assert.equal(await evaluate(`return document.querySelector('[data-hh-focus]')?.id`), 'beside', 'and the ring goes along');

  await log();
  await press('down', 'right', 'a');
  assert.deepEqual(await log(), ['word1'], 'the words of a transcript, plain text to a mouse, can be reached and cut');

  // Sheet: focus stays inside, and returns to what opened it
  await focusOn('sheet');
  await press('a');
  assert.equal(await focus(), 'card-ok', 'a sheet takes focus; a card in it with a dialog role is not an overlay');
  assert.deepEqual(await undersized(), []);
  await evaluate('axes(0, 0, 0, 1); for (let i = 0; i < 5; i += 1) await polled(); letGo(); await frames();');
  assert.ok(await evaluate<number>(`return document.getElementById('sheet-body').scrollTop`) > 40, 'the stick scrolls the panel from its header too');
  await press('left', 'up', 'up', 'up', 'left');
  assert.equal(await evaluate(`return !!document.activeElement.closest('.hh-remap,[role="alertdialog"]')`), true, 'focus does not leak out of the sheet');
  await log();
  await press('b');
  assert.deepEqual(await log(), ['shell:back']);
  assert.equal(await focus(), 'sheet', 'closing the sheet gives focus back');

  // One B, one layer
  for (const [name, inside] of [['away', 'away-ok'], ['escape', 'escape-ok'], ['outside', 'menu-item']] as const) {
    await focusOn(name);
    await press('a');
    assert.equal(await focus(), inside, `${name}: focus moves into the overlay`);
    await log();
    await press('b');
    assert.equal(await exists(`#${inside}`), false, `${name}: B closes it`);
    assert.deepEqual((await log()).filter((line) => line.startsWith('shell')), [], `${name}: and nothing else`);
    assert.equal(await focus(), name, `${name}: focus returns to its button`);
    assert.equal(await evaluate(`return document.activeElement.hasAttribute('data-hh-focus')`), true, `${name}: and still shows`);
  }
  await focusOn('outside');
  await press('a', 'a');
  assert.equal(await focus(), 'escape-ok', 'the item of a menu opens a dialog in its place');
  await press('b');
  assert.equal(await focus(), 'outside', 'closing that gives focus back to the button of the menu');
  await focusOn('late');
  await press('a');
  await evaluate('await new Promise((r) => setTimeout(r, 200))');
  await press('a');
  assert.equal(await focus(), 'escape-ok', 'A goes to a dialog that opened by itself, not to what is under it');
  await press('b');
  await focusOn('guarded');
  await press('a');
  assert.equal(await focus(), 'guarded-field', 'a dialog does not start on its close button');
  await press('b');
  assert.equal(await exists('#warned'), true, 'a dialog that answers Escape with a warning is not forced shut');
  await press('b');
  assert.equal(await exists('#guarded-ok'), false);

  // Replacements for the browser's own dialogs and drop-downs
  await log();
  await focusOn('confirm');
  await press('a');
  assert.equal(await exists('.hh-dialog'), true);
  assert.deepEqual(await undersized(), []);
  await press('a');
  await focusOn('confirm');
  await press('a', 'left', 'a');
  await focusOn('confirm');
  await press('a', 'b');
  await focusOn('alert');
  await press('a', 'a');
  assert.deepEqual((await log()).filter((line) => line.includes(':')), ['confirm:true', 'confirm:false', 'confirm:false', 'alert:done']);
  assert.equal(await focus(), 'alert');
  await focusOn('select');
  await press('a');
  assert.equal(await evaluate('return document.activeElement.textContent'), 'Medium', 'the picker opens on the current option');
  await press('down', 'a');
  assert.deepEqual(await log(), ['select:d'], 'a disabled option is skipped, and React hears the change once');
  assert.deepEqual([await value('#select'), await focus()], ['d', 'select']);

  await focusOn('blur');
  await press('a', 'a');
  assert.equal(await evaluate('return document.activeElement.textContent'), 'Folder 30');
  assert.equal(await evaluate(`const r = document.activeElement.getBoundingClientRect(); return document.activeElement.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))`),
    true, 'a list longer than the screen scrolls to it');
  await press('down', 'a');
  assert.deepEqual((await log()).filter((line) => line.startsWith('folder')), ['folder:31'], 'a menu that closes on blur or scroll survives its own picker');
  assert.equal(await focus(), 'folder');
  await press('b');
  assert.equal(await exists('#folder'), false);

  // Sliders
  await focusOn('range');
  // All of it in one trip: a pause between the steps would end the group.
  const [stepped, held] = await evaluate<string[]>(`const range = document.getElementById('range');
    await press('right', 'right', 'left'); const stepped = range.value;
    hold('right'); await new Promise((r) => setTimeout(r, 700)); letGo(); await new Promise((r) => setTimeout(r, 600));
    return [stepped, range.value];`);
  assert.equal(stepped, '51');
  assert.ok(Number(held) > 53, 'holding moves faster');
  assert.equal((await log()).filter((line) => line === 'gesture:end').length, 1, 'a run of steps is one undo group');

  await focusOn('range');
  await press('a');
  assert.equal(await focus(), 'color', 'A goes on to what is beside a slider, where left and right cannot');

  // On-screen keyboard
  await focusOn('note');
  await press('a');
  assert.equal(await exists('.hh-osk'), true);
  assert.deepEqual(await undersized(), []);
  assert.equal(await evaluate(`const k = document.querySelector('.hh-osk').getBoundingClientRect(), f = document.getElementById('note').getBoundingClientRect(); return k.bottom <= f.top || f.bottom <= k.top`), true, 'the keyboard never covers the field');
  assert.equal(await focus(), 'note', 'the field keeps focus');
  await press('a', 'right', 'a', 'ls', 'a', 'y', 'a', 'x', 'lb', 'lb', 'x');
  assert.equal(await value('#note'), 'qW ', 'typed q w W space w, then backspace, two steps left, backspace');
  await press('menu');
  assert.deepEqual((await log()).filter((line) => /send|window/.test(line)), ['send:qW '], 'Enter reaches the field and not the editor');
  assert.equal(await value('#note'), '');
  assert.equal(await exists('.hh-osk'), false, 'a sent message uncovers its answer');
  await press('a', 'ls', 'menu');
  assert.equal(await value('#note'), '\n', 'with shift it is a new line');
  await press('b');
  assert.deepEqual([await exists('.hh-osk'), await focus()], [false, 'note']);
  assert.equal(await evaluate(`return document.getElementById('note').hasAttribute('inputmode')`), false);
  await focusOn('prompt');
  await log();
  await press('a');
  assert.deepEqual([await exists('.hh-osk'), await value('.hh-dialog input')], [true, 'old']);
  await press('a', 'menu');
  assert.deepEqual((await log()).filter((line) => line.startsWith('prompt:')), ['prompt:q'], 'typing replaces the old name, Enter confirms');
  assert.deepEqual([await exists('.hh-osk'), await focus()], [false, 'prompt']);
  await evaluate(`document.querySelector('#scalar button').focus()`);
  await press('a');
  assert.equal(await exists('.hh-osk'), true, 'a value that turns into a field opens the keyboard');
  await press('x', 'up', 'a', 'a', 'menu');
  assert.deepEqual((await log()).filter((line) => line.startsWith('scalar')), ['scalar:11']);
  assert.equal(await exists('.hh-osk'), false, 'the keyboard leaves with its field');
  await focusOn('color');
  await press('a', 'x', 'up', 'a', 'a', 'a', 'a', 'a', 'a', 'menu');
  assert.deepEqual((await log()).filter((line) => line.startsWith('color')), ['color:#111111']);
  await focusOn('date');
  await press('a');
  await evaluate(`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(document.activeElement, '2026-12-31');
    document.activeElement.dispatchEvent(new Event('input', { bubbles: true }));`);
  await press('menu');
  assert.deepEqual((await log()).filter((line) => line.startsWith('date')), ['date:2026-12-31'], 'a date is typed whole: the field takes no part of one');
  await focusOn('ctx');
  await press('rs');
  assert.deepEqual(await log(), ['ctx:true'], 'R3 opens the right-click menu at the control');

  // Remapping
  await focusOn('sheet');
  await press('a');
  await evaluate(`[...document.querySelectorAll('.hh-remap-row')].find((el) => el.textContent.startsWith('切分')).focus()`);
  await press('a', 'x');
  assert.equal(await evaluate(`return document.activeElement.querySelector('kbd').textContent`), 'X', 'the next button is bound, not acted on');
  await press('b');
  await log();
  await press('x', 'y');
  assert.deepEqual(await log(), ['shell:split', 'shell:play-pause']);
  await evaluate(`localStorage.removeItem('cc.padmap.v1')`);

  // Analog input costs no render
  const renders = await evaluate<number>('return harness.renders');
  await evaluate(`window.searches = 0; const all = document.querySelectorAll;
    document.querySelectorAll = (selector) => { window.searches += 1; return all.call(document, selector); };`);
  await evaluate('axes(1, 0, 0, 0); for (let i = 0; i < 10; i += 1) await frames(); letGo(); await frames();');
  const jogs = (await log()).filter((line) => line === 'shell:jog').length;
  assert.ok(jogs > 10, `the stick reports on every poll (${jogs})`);
  assert.equal(await evaluate('return harness.renders'), renders);
  const searches = await evaluate<number>('delete document.querySelectorAll; return window.searches');
  assert.ok(searches < jogs / 2, `nor a search of the page per report (${searches} for ${jogs})`);

  // One press reported twice, by a real key and by the pad
  await focusOn('second');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' };
  await evaluate(`hold('a'); await polled(); stopClock(true);`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await evaluate('stopClock(false); letGo(); await frames();');
  assert.deepEqual(await log(), ['second'], 'pad then key');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await evaluate(`await new Promise((r) => setTimeout(r, 120)); await press('a')`);
  assert.deepEqual(await log(), ['second'], 'from then on the pad speaks for both');

  // Touch
  await tap('#second');
  assert.equal(await exists('[data-hh-focus]'), false, 'touch hides the focus ring');
  await tap('#outside');
  await tap('#menu-name');
  assert.equal(await exists('.hh-osk'), false, 'in a language that needs an input method, a tap leaves typing to the system');
  await tap('#second');
  await evaluate(`localStorage.setItem('cc.locale', 'en')`);
  await open();
  await tap('#outside');
  await tap('#menu-name');
  assert.equal(await exists('.hh-osk'), true, 'tapping a field opens the keyboard');
  await tap(oskKey('h'));
  await tap(oskKey('i'));
  assert.equal(await exists('#menu-name'), true, 'typing does not count as a press outside the menu');
  assert.equal(await value('#menu-name'), 'hi');
  await log();
  await tap(oskKey('关闭键盘'));
  assert.equal(await exists('.hh-osk'), false);
  assert.deepEqual(await log(), [], 'the tap that closes the keyboard does not reach the button behind it');
  await tap('#second');
  await tap('#select');
  assert.equal(await exists('.hh-picker-list'), true, 'a tapped drop-down opens the large list');
  await tap('.hh-picker-option');
  assert.equal(await value('#select'), 'a');

  await tap('#blur');
  await tap('#folder');
  await tap('.hh-picker-option:nth-of-type(30)');
  assert.deepEqual((await log()).filter((line) => line.startsWith('folder')), ['folder:29'], 'nor does a tap in the picker count as outside the menu');

  // From touch back to the pad
  await tap('#second');
  await tap('#note');
  await tap(oskKey('关闭键盘'));
  await log();
  await evaluate('await connectPad()');
  await focusOn('second');
  await press('a');
  assert.deepEqual(await log(), ['second'], 'A works after the on-screen keyboard was used by touch');

  // Losing the pad
  await evaluate('await connectPad(); window.pads = []; await frames();');
  assert.equal((await log()).at(-1), 'disconnect');
  assert.equal(await exists('[role="status"]'), true, 'and the user is told');
} finally {
  if (browser) await browser.close({ silent: true });
  server.close();
}

console.log('input.browser.verify: pad, touch and mirrored keys work through focus, overlays, dialogs and the keyboard');
