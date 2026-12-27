// Two ways to use the handheld app in a test, with nothing in common but the names on the
// screen: a controller that walks the focus, and fingers that tap, swipe and drag.
import assert from 'node:assert/strict';
import { wait, type HandheldPage } from './handheldApp.verify-support';
import type { PadButton } from './gamepad/stepPad';

export interface Hands {
  /** Press the control with this name, or else one whose name starts with it or has it in it. */
  choose: (name: string, within?: string) => Promise<void>;
  /** Close the open panel. */
  back: () => Promise<void>;
  /** Close the open menu. */
  leaveMenu: () => Promise<void>;
  /** Write into the chosen field with the on-screen keyboard. */
  type: (text: string) => Promise<void>;
  caretLeft: () => Promise<void>;
  closeKeyboard: () => Promise<void>;
  /** The keyboard's Enter. */
  enter: () => Promise<void>;
  /** Move the playhead forward to this second. */
  jogTo: (seconds: number) => Promise<void>;
  split: () => Promise<void>;
  /** Shorten the chosen clip at its end. */
  trimEnd: (frames: number) => Promise<void>;
  undo: () => Promise<void>;
}

const find = (name: string, within: string): string => `(() => {
  const label = (e) => (e.getAttribute('aria-label') || e.innerText || e.title || e.placeholder || '').trim().replace(/\\s+/g, ' ');
  const all = [...document.querySelectorAll(${JSON.stringify(within)})]
    .flatMap((root) => [...root.querySelectorAll('button, a[href], input, textarea, select, summary, [role=button]')])
    .filter((e) => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0 && !e.disabled);
  const wanted = ${JSON.stringify(name)};
  return all.find((e) => label(e) === wanted) ?? all.find((e) => label(e).startsWith(wanted)) ?? all.find((e) => label(e).includes(wanted));
})()`;

/** The playhead's position in seconds, as the timeline shows it. */
export const playhead = (app: HandheldPage): Promise<number> => app.run(`(() => {
  const [minutes, seconds] = document.querySelector('.hh-timeline > span').textContent.split(' / ')[0].split(':');
  return Number(minutes) * 60 + Number(seconds);
})()`);

/** The last few frames to this second, one at a time. */
async function stepTo(app: HandheldPage, seconds: number, step: (forward: boolean) => Promise<void>): Promise<void> {
  for (let steps = 0, at = await playhead(app); at !== seconds; steps += 1, at = await playhead(app)) {
    assert.ok(steps < 60, `the playhead stays at ${at} on the way to ${seconds}`);
    await step(at < seconds);
  }
}

const appears = (app: HandheldPage, name: string, within: string) => app.until(`!!${find(name, within)}`, `"${name}" in ${within}`, 60);

export function padHands(app: HandheldPage): Hands {
  const { press, run } = app;
  /** Walk the focus towards the control as somebody who sees the screen would, trying every way from a place before one again. */
  const walkTo = async (name: string, within: string) => {
    const tried = new Set<string>();
    for (let step = 0; step < 60; step += 1) {
      const at = await run<{ there: boolean; from: string; ways: PadButton[] } | null>(`(() => {
        const to = ${find(name, within)}, from = document.activeElement;
        if (!to) return null;
        const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
        const dx = b.x + b.width / 2 - a.x - a.width / 2, dy = b.y + b.height / 2 - a.y - a.height / 2;
        const beside = b.right <= a.left || b.left >= a.right, above = b.bottom <= a.top || b.top >= a.bottom;
        const across = dx < 0 ? ['left', 'right'] : ['right', 'left'], along = dy < 0 ? ['up', 'down'] : ['down', 'up'];
        const [first, second] = above && (!beside || Math.abs(dy) > Math.abs(dx)) ? [along, across] : [across, along];
        return { there: from === to, from: from.outerHTML.slice(0, 80) + from.textContent.slice(0, 80) + a.x + ',' + a.y, ways: [first[0], second[0], second[1], first[1]] };
      })()`);
      if (!at) { await wait(200); continue; }
      if (at.there) return;
      const way = at.ways.find((button) => !tried.has(at.from + button));
      // The page may have changed on the way.
      if (!way) { tried.clear(); await wait(200); continue; }
      tried.add(at.from + way);
      await press(way);
    }
    assert.fail(`the controller got lost on the way to "${name}"`);
  };
  return {
    async choose(name, within = 'body') {
      await appears(app, name, within);
      await walkTo(name, within);
      await press('a');
      await wait(200);
    },
    back: () => press('b'),
    leaveMenu: () => press('b'),
    async type(text) {
      for (const key of text) {
        for (let step = 0; step < 20; step += 1) {
          const [from, to] = await run<[string, string | undefined]>(`[document.querySelector('.hh-osk [data-cursor]').dataset.oskKey,
            [...document.querySelectorAll('.hh-osk-key')].find((e) => e.getAttribute('aria-label') === '${key}')?.dataset.oskKey]`);
          if (from === to) break;
          if (!to) { await press('view'); continue; } // It is on another page of the keyboard.
          const [row, column] = from.split(',').map(Number) as [number, number];
          const [toRow, toColumn] = to.split(',').map(Number) as [number, number];
          await press(toRow < row ? 'up' : toRow > row ? 'down' : toColumn < column ? 'left' : 'right');
        }
        await press('a');
      }
    },
    caretLeft: () => press('lb'),
    closeKeyboard: () => press('b'),
    enter: () => press('menu'),
    async jogTo(seconds) {
      await run(`fakePad.axes(1, 0, 0, 0)`);
      for (const end = Date.now() + 120_000; await playhead(app) < seconds - 0.4 && Date.now() < end;) await wait(10);
      await run(`fakePad.letGo()`);
      await stepTo(app, seconds, (forward) => press(forward ? 'rb' : 'lb'));
    },
    split: () => press('y'),
    async trimEnd(frames) {
      await this.choose('Trim end', '.hh-timeline');
      for (let frame = 0; frame < frames; frame += 1) await press('lb');
      await press('a');
    },
    async undo() {
      await press('view');
      await this.choose('Undo', '.hh-quick');
    },
  };
}

export function touchHands(app: HandheldPage): Hands {
  const { touch, drag, run } = app;
  /** Swipe the control into reach if something hides it, then tap it. */
  const tap = async (name: string, within = 'body') => {
    await appears(app, name, within);
    for (let swipe = 0; swipe < 25; swipe += 1) {
      const at = await run<{ x: number; y: number; dx: number; dy: number; reach: boolean } | null>(`(() => {
        const to = ${find(name, within)};
        if (!to) return null;
        const r = to.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit && (to.contains(hit) || hit.closest('label')?.contains(to))) return { x, y, dx: 0, dy: 0, reach: true };
        let box = to.parentElement;
        const scrolls = (e) => { const s = getComputedStyle(e); return (e.scrollHeight > e.clientHeight + 1 && /auto|scroll/.test(s.overflowY)) || (e.scrollWidth > e.clientWidth + 1 && /auto|scroll/.test(s.overflowX)); };
        while (box && !scrolls(box)) box = box.parentElement;
        if (!box) return { x, y, dx: 0, dy: 0, reach: false };
        const b = box.getBoundingClientRect(), cx = b.x + b.width / 2, cy = b.y + b.height / 2, half = (size) => size * 0.35;
        const limit = (distance, size) => Math.max(-half(size), Math.min(half(size), distance));
        return { x: cx, y: cy, dx: x < b.left || x > b.right ? limit(cx - x, b.width) : 0, dy: y < b.top || y > b.bottom ? limit(cy - y, b.height) : 0, reach: false };
      })()`);
      if (at?.reach) {
        await touch('touchStart', [at]);
        await touch('touchEnd', []);
        await wait(300);
        return;
      }
      if (at && (at.dx || at.dy)) await drag([{ x: at.x - at.dx / 2, y: at.y - at.dy / 2 }], [{ x: at.x + at.dx / 2, y: at.y + at.dy / 2 }]);
      else await wait(200);
    }
    assert.fail(`a finger cannot reach "${name}"`);
  };
  return {
    choose: tap,
    back: () => tap('Close', '.hh-sheet:not([hidden])'),
    async leaveMenu() {
      await touch('touchStart', [{ x: 20, y: 200 }]);
      await touch('touchEnd', []);
      await wait(300);
    },
    async type(text) { for (const key of text) await tap(key, '.hh-osk'); },
    caretLeft: () => tap('Move the cursor left', '.hh-osk'),
    closeKeyboard: () => tap('Close the keyboard', '.hh-osk'),
    enter: () => tap('Enter', '.hh-osk'),
    async jogTo(seconds) {
      // The ruler runs under the fixed playhead: drag it, then finish with the frame buttons.
      const { x, y, perSecond } = await run<{ x: number; y: number; perSecond: number }>(`(() => {
        const first = document.querySelector('[data-timeline-clip]'), clip = first.getBoundingClientRect(), lane = document.querySelector('.hh-timeline').getBoundingClientRect();
        return { x: lane.x + lane.width * 0.6, y: lane.bottom - 30, perSecond: clip.width / Number(first.getAttribute('aria-label').split(':').at(-1)) };
      })()`);
      for (let left = seconds - await playhead(app); left > 0.3; left = seconds - await playhead(app)) {
        await drag([{ x, y }], [{ x: x - Math.min(400, Math.max(20, left * perSecond)), y }]);
      }
      await stepTo(app, seconds, (forward) => tap(`${forward ? 'Forward' : 'Back'} 1 frame`, '.hh-transport'));
    },
    split: () => tap('Split', '.hh-transport'),
    async trimEnd(frames) {
      await tap('Trim end', '.hh-timeline');
      for (let frame = 0; frame < frames; frame += 1) await tap('Back 1 frame', '[data-trim-bar]');
      await tap('Done', '[data-trim-bar]');
    },
    undo: () => tap('Undo', '.hh-topbar'),
  };
}
