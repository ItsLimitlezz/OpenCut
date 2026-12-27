// The handheld layout of the real app in headless Chrome, at the screen sizes of
// the ROG Ally and the Steam Deck. The app runs with a throwaway home folder.
import assert from 'node:assert/strict';
import { startHandheldApp, wait } from './handheldApp.verify-support';
import { SHEET_TABS } from './sheets/sheets';

/** Text and targets that are too small for a 7-inch screen, in px of the 1280 px canvas. Clips are as wide as they last. */
const TOO_SMALL = `(() => {
  const scale = Math.max(1, innerWidth / 1280), content = '.cc-preview-canvas, [data-timeline-clip], .cc-track-lane, .cc-ruler-lane, svg, option, script, style', found = [];
  const shown = (e) => { const r = e.getBoundingClientRect(); return e.checkVisibility({ visibilityProperty: true }) && r.width > 1 && r.height > 1 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight ? r : null; };
  const name = (e) => e.tagName + ' ' + (e.getAttribute('aria-label') || e.textContent || e.className).trim().slice(0, 30);
  for (const e of document.querySelectorAll('body *')) {
    if (e.closest(content) || !shown(e)) continue;
    const text = [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
    const size = parseFloat(getComputedStyle(e).fontSize) * (e.currentCSSZoom ?? 1) / scale;
    // Badges on top of a thumbnail may be a step smaller.
    if (text && size < 12.99) found.push('text ' + size.toFixed(1) + ' ' + name(e));
    if (!e.matches('button, select, summary, textarea, a[href], input:not([type=hidden])')) continue;
    // A finger may also land on the label of a check box, or on the room around one without.
    const check = e.matches('[type=checkbox], [type=radio]'), label = check && e.closest('label'), room = check && !label ? 20 * scale : 0;
    const box = (label || e).getBoundingClientRect(), r = { width: box.width + room, height: box.height + room };
    if (r.width / scale < 43.5 || r.height / scale < 43.5) found.push('target ' + Math.round(r.width / scale) + 'x' + Math.round(r.height / scale) + ' ' + name(e));
  }
  return found;
})()`;
const SHEETS = `[...document.querySelectorAll('.hh-sheet')].filter((e) => e.checkVisibility()).map((e) => e.dataset.hhSheet ?? 'menu')`;
const OUTSIDE = `[...document.querySelectorAll('.hh-topbar, .hh-topbar button, .hh-transport, .hh-hints, .hh-sheet, .hh-viewer')].filter((e) => e.checkVisibility()).filter((e) => {
  const r = e.getBoundingClientRect(); return r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1;
}).map((e) => e.className + ' ' + (e.getAttribute('aria-label') ?? ''))`;
/** Controls under another one of their panel at their middle, where a finger aims, even when scrolled into view. */
const COVERED = `[...document.querySelectorAll('.hh-sheet button, .hh-topbar button, .hh-transport button')].filter((e) => {
  const covered = () => {
    const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!e.checkVisibility({ visibilityProperty: true }) || e.disabled || r.width < 2 || y > innerHeight || y < 0) return false;
    const top = document.elementFromPoint(x, y), other = top?.closest('button');
    return other && !e.contains(top) && !other.contains(e) && other.closest('.hh-sheet') === e.closest('.hh-sheet');
  };
  return covered() && (e.scrollIntoView({ block: 'nearest', inline: 'nearest' }), covered());
}).map((e) => e.getAttribute('aria-label') || e.title || e.textContent)`;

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
  // Whatever a panel still had to finish by itself would count as rendered here.
  await new Promise((resolve) => requestIdleCallback(resolve, { timeout: 1000 }));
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

const { cdp, run, until, open, resize, ...app } = await startHandheldApp();
try {
  const click = async (selector: string) => { await run(`document.querySelector(${JSON.stringify(selector)}).click()`); await wait(250); };
  const press = async (button: string) => {
    await run(`import('/src/handheld/padRouter.ts').then((pad) => pad.routePadEvent({ kind: 'press', button: '${button}' }, 16))`);
    await wait(250);
  };

  /** The buttons that are announced. The bar draws them a moment after a change, later on a busy computer. */
  const announced = async (expected: string[], what: string) => {
    await until(`${HINTS}.join() === ${JSON.stringify(expected.join())}`, what).catch(() => undefined);
    assert.deepEqual(await run(HINTS), expected, what);
  };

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

  // ── Each part of the library shows its own content, with every button in sight ──
  await click('[data-hh-tab="library"]');
  await run(`([...document.querySelectorAll('.cc-library-tabs button')].find((button) => button.textContent === 'Sound Effects').click(), true)`);
  await until(`document.querySelector('.cc-sound-row')`, 'the sounds');
  assert.equal(await run(`(() => {
    const [play, name, , , add] = document.querySelector('.cc-sound-row').children, list = document.querySelector('.cc-sound-list');
    const box = (e) => e.getBoundingClientRect();
    return box(play).right <= box(name).left && box(add).right <= box(list).right && box(play).bottom <= box(play.closest('.cc-sound-row').parentElement).bottom;
  })()`), true, 'a sound has room for its buttons');
  await run(`([...document.querySelectorAll('.cc-library-panel button')].find((button) => button.textContent.includes('Extension Center')).click(), true)`);
  await until(`document.querySelector('.cc-library-panel [aria-label="Back to library"]')`, 'the extension center');
  await click('.hh-segments button:last-child');
  await until(`document.querySelector('.cc-skill-actions')`, 'the skills after the extension center');
  assert.deepEqual(await run(`[...document.querySelectorAll('.hh-sheet button')].filter((e) => e.checkVisibility() && !e.checkVisibility({ opacityProperty: true })).map((e) => e.title)`), []);
  await click('[data-hh-tab="library"]');

  // ── A browser dialog of the desktop leaves the keyboard and the controller usable ──
  await click('[data-hh-tab="agent"]');
  await click('.hh-agent .pl-trigger');
  await until(`document.querySelector('.pl-dialog input:enabled')`, 'the product library');
  await press('down');
  assert.equal(await run(`document.activeElement.type`), 'search', 'focus is in the dialog');
  await press('a');
  assert.equal(await run(reachable('.hh-osk button')), true, 'the keyboard is above the dialog');
  for (const open of [true, false]) {
    await press('b');
    assert.deepEqual(await run(`[${SHEETS}, !!document.querySelector('dialog[open]'), !!document.querySelector('.hh-osk')]`), [['agent'], open, false], 'B closes one at a time');
  }
  await click('[data-hh-tab="agent"]');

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
  await until(`${HINTS}.slice(0, 2).join() === 'Trim 1 frame,Apply'`, 'the buttons of a trim');
  await click('[data-hh-tab="mixer"]');
  await until(`${HINTS}.includes('Switch panel')`, 'a panel opened during a trim takes the buttons');
  await press('b');
  assert.deepEqual(await run(SHEETS), [], 'so B closes it');
  await until(`${HINTS}[1] === 'Apply'`, 'the trim, which is still there');
  await press('b');
  await until(`${HINTS}[1] === 'Play/pause'`, 'the end of the trim');
  await press('view');
  await announced(['Select', 'Back', 'Scroll', 'Play/pause'], 'under a menu nothing else works');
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

  // ── The desktop's own menus are announced as well ──
  await click('[data-hh-tab="agent"]');
  await click('.hh-agent [aria-label="More tools"]');
  await announced(['Select', 'Back', 'Scroll', 'Play/pause'], 'the panel buttons do nothing under a menu');
  await press('b');
  await until(`${HINTS}.includes('Switch panel')`, 'and are back with the panel');
  await click('[data-hh-tab="transcript"]');
  await run(`document.querySelector('.hh-sheet:not([hidden]) select').focus()`);
  await press('a');
  await announced(['Select', 'Back', 'Scroll', 'Play/pause'], 'the same for the list of a drop-down');
  await press('b');
  await press('b');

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

  // ── A project opens on its own controls, not on the button that left the last one ──
  await run(`document.querySelector('.hh-topbar button').focus()`);
  await run(`(location.hash = '#/', true)`);
  await until(`document.querySelector('[title="Delete"]')`, 'the project list');
  const asked = `document.querySelectorAll('[title="Delete"]').length < window.cards`;
  for (const [how, takeBack] of [['B', () => press('b')], ['moving on', () => press('up')]] as const) {
    await run(`(window.cards = document.querySelectorAll('[title="Delete"]').length, document.querySelector('[title="Delete"]').focus(), true)`);
    await press('a');
    assert.equal(await run(asked), true, 'deleting a project asks first');
    await takeBack();
    assert.equal(await run(asked), false, `${how} takes the deletion back`);
  }
  // A finger gives focus to nothing, and only what has focus can lose it.
  await click('[title="Delete"]');
  await run(`(document.activeElement.blur(), true)`);
  await wait(100);
  assert.equal(await run(asked), false, 'and so does a tap beside it');
  await run(`document.querySelector('[title="Rename"]').focus()`);
  await press('a');
  await press('b');
  await press('b');
  assert.equal(await run(`!!document.querySelector('[title="Double-click to rename"]')`), true, 'B leaves the name as it was');
  await run(`(location.hash = '${editor}', true)`);
  await until(`document.querySelector('.hh-timeline-row')`, 'the project again');
  assert.equal(await run(`document.activeElement.getAttribute('aria-label')`), 'Play');

  // ── The handles around the picture are for a finger: the controller steps past them, never moving the picture ──
  await click('[data-timeline-clip]');
  await until(`document.querySelector('.cc-preview-transform-handle')`, 'the handles');
  const time = `document.querySelector('.hh-timeline > span').textContent.split(' / ')[0]`;
  const start = await run(time);
  const frame = `document.querySelector('.cc-preview-transform-outline polygon').getAttribute('points')`;
  const picture = await run(frame);
  await run(`(document.querySelector('.cc-preview-transform-handle').focus(), true)`);
  // Back, because the playhead is on the last frame of the clip.
  await press('lb');
  assert.notEqual(await run(time), start, 'LB steps a frame with a handle still focused');
  assert.equal(await run(frame), picture, 'and leaves the picture where it is');
  assert.deepEqual(await run(`import('/src/handheld/focus/focusables.ts').then((m) => m.focusablesIn(document.body)
    .filter((el) => el.closest('.cc-preview-transform-overlay')).map((el) => el.className))`), [], 'no handle is a stop');

  // ── Another layout right after an edit: saved first, because the browser would ask in a dialog no controller can use ──
  await until(`window.dispatchEvent(new Event('beforeunload', { cancelable: true }))`, 'the save');
  await click('[data-hh-tab="menu"]');
  await run(`(window.addEventListener('beforeunload', (event) => sessionStorage.setItem('asked', event.defaultPrevented)),
    // After the answer to this, which the page would take with it.
    setTimeout(() => document.querySelector('[data-timeline-clip]:not([aria-pressed="true"])').click(), 100),
    setTimeout(() => [...document.querySelectorAll('.hh-row')].find((row) => row.textContent === 'Switch to desktop layout').click(), 120), true)`);
  await until(`document.querySelector('.cc-topbar')`, 'the desktop layout', 60);
  assert.equal(await run(`sessionStorage.getItem('asked')`), 'false', 'nothing was left to save');
  await open(`/?ui=handheld${editor}`);
  await until(`document.querySelector('.hh-timeline-row')`, 'the handheld layout again', 60);

  // ── Sizes ──
  for (const [width, height] of [[1920, 1080], [1536, 864], [1280, 720], [1280, 800]] as const) {
    await resize(width, height);
    // Some sizes are worked out once per load, and a handheld does not change its screen.
    await run('(location.reload(), true)').catch(() => undefined);
    await wait(300);
    await until(`document.readyState === 'complete' && document.querySelector('.hh-timeline-row') && document.querySelector('.cc-preview-canvas') && document.querySelector('.hh-agent > .cc-chat-panel')`, 'the reloaded editor', 60);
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
      await app.shoot(process.env.HH_SHOTS, `${width}x${height}-${id ?? 'editor'}`);
      assert.deepEqual(await run(`[document.documentElement.scrollWidth, document.documentElement.scrollHeight]`), [width, height], `${at} fits the screen`);
      assert.deepEqual(await run(OUTSIDE), [], `${at}: nothing is cut off`);
      assert.deepEqual(await run(TOO_SMALL), [], `${at}: readable and tappable`);
      if (id !== 'quick' && id !== 'export' && id !== 'files') assert.deepEqual(await run(COVERED), [], `${at}: every control can be hit`);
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
  await app.close();
}
