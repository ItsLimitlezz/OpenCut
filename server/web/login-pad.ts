// A controller on the pages before the editor: it moves between the fields and types with a keyboard on the
// screen. The buttons and the keys are those of the handheld editor, whose tables this file shares.
import enWords from '../../src/i18n/dict/en/handheld.ts';
import itWords from '../../src/i18n/dict/it/handheld.ts';
import koWords from '../../src/i18n/dict/ko/handheld.ts';
import { RU as ruWords } from '../../src/i18n/dict/ru/index.ts';
import thWords from '../../src/i18n/dict/th/handheld.ts';
import type { Locale } from '../../src/i18n/locale.ts';
import { PAD_ACTIONS, padInputLabel, type PadContext } from '../../src/handheld/gamepad/padActions.ts';
import { REPEAT_DELAY_MS, REPEAT_MS } from '../../src/handheld/gamepad/stepPad.ts';
import { nextPage, oskPages, oskRows, type OskAction, type OskKey, type OskPage } from '../../src/handheld/osk/oskLayouts.ts';

/** What is on the key, its name in the dictionaries, and the action of the controller that does the same. */
const FACES: Readonly<Record<OskAction, readonly [text: string, name: string, action: string]>> = {
  shift: ['⇧', '切换大小写', 'osk-shift'],
  page: ['', '切换键盘布局', 'osk-page'], // shows the page it switches to
  space: ['␣', '空格', 'osk-space'],
  left: ['←', '光标左移', 'osk-caret-left'],
  right: ['→', '光标右移', 'osk-caret-right'],
  backspace: ['⌫', '退格', 'osk-backspace'],
  enter: ['↵', '回车', 'osk-enter'],
  close: ['✕', '关闭键盘', 'osk-close'],
};
const PAGE_FACES: Readonly<Record<OskPage, string>> = { letters: 'abc', cyrillic: 'абв', symbols: '#+=', accents: 'áñü' };
const WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = { en: enWords, it: itWords, ko: koWords, ru: ruWords, th: thWords };

/** `lang` is that of the page. */
export function keyboard(lang: string, escaped: (text: string) => string): string {
  const locale = lang.slice(0, 2) as Locale;
  const named = (name: string) => `aria-label="${escaped(WORDS[locale]?.[name] ?? name)}"`;
  const pages = oskPages(locale);
  const button = (page: OskPage, { action, text }: OskKey) => {
    if (!action) return `<button type="button" tabindex="-1">${escaped(text!)}</button>`;
    const [face, name, does] = FACES[action];
    const { input } = PAD_ACTIONS.find((known) => known.action === does)!;
    return `<button type="button" tabindex="-1" data-do="${does}" ${named(name)}>${face || PAGE_FACES[nextPage(pages, page)]}<kbd>${padInputLabel(input)}</kbd></button>`;
  };
  return `<div id="osk" role="group" ${named('屏幕键盘')} hidden>
${pages.map((page) => `<div>${oskRows(page, false).map((row) => `<div>${row.map((key) => button(page, key)).join('')}</div>`).join('\n')}</div>`).join('\n')}
</div>`;
}

const widths = oskRows('letters', false).at(-1)!.map(({ action, width }) => `[data-do=${FACES[action!][2]}] { flex-grow: ${width}; }`);

/** The sizes of handheld.css, where 1280 pixels are the width of the screen. The page scrolls behind the keyboard. */
export const PAD_STYLE = `
:root { --key: min(2.75rem, 11vh); --osk: calc(5 * var(--key) + 1.8rem); }
:root[data-ui=handheld] { font-size: max(1rem, 1.25vw); }
@media (pointer: coarse) { :root:not([data-ui=desktop]) { font-size: max(1rem, 1.25vw); } }
[data-pad] :focus { outline: .1875rem solid #39e7ff; outline-offset: .125rem; }
:root:has(#osk:not([hidden])) { scroll-padding: 2.5rem 0 calc(var(--osk) + 1rem); }
:root:has(#osk:not([hidden])) body { padding-bottom: calc(var(--osk) + 1rem); }
#osk { position: fixed; inset: auto 0 0; padding: .375rem max(.375rem, 50vw - 30rem); background: #141619;
  border-top: 1px solid #262a2f; box-shadow: 0 -.5rem 1.75rem #0006; touch-action: manipulation; user-select: none; }
#osk > div > div { display: flex; gap: .25rem; margin: .125rem 0; }
#osk button { position: relative; flex: 1 0; min-width: 0; min-height: 0; height: var(--key); padding: 0; border: 1px solid #262a2f; border-radius: .3125rem;
  background: #1c1f23; color: #f4f5f6; font-size: 1.0625rem; font-weight: 500; }
#osk button[data-cursor] { outline: 2px solid #39e7ff; outline-offset: -1px; background: #262a2f; }
#osk[data-upper] [data-do=osk-shift] { color: #39e7ff; }
#osk kbd { position: absolute; top: 0; right: .25rem; color: #949ba3; font: 500 .625rem system-ui, sans-serif; }
${widths.map((rule) => `#osk ${rule}`).join('\n')}`;

const bindings = (context: PadContext, wanted: RegExp) => Object.fromEntries(PAD_ACTIONS
  .filter((known) => known.context === context && wanted.test(known.action))
  .map(({ input, action, repeat = false }) => [input, [action, repeat]]));

/** Goes behind the script of the page, which has `at`. */
export const PAD_SCRIPT = `
const PAD = ${JSON.stringify({ page: bindings('main', /^(?:accept|focus-(?:up|down))$/), osk: bindings('osk', /./) })};
const BUTTONS = ['a', 'b', 'x', 'y', 'lb', 'rb', 'lt', 'rt', 'view', 'menu', 'ls', 'rs', 'up', 'down', 'left', 'right'];
const root = document.documentElement;
const osk = at('osk');
let field, page, key;

const isText = (element) => element.matches('input:not([type=checkbox], [readonly])');
const stops = () => [...document.querySelectorAll('main :is(input:not([type=hidden], [readonly]), button, a)')].filter((element) => element.offsetParent);
const walk = (step) => {
  const all = stops();
  const now = all.indexOf(document.activeElement);
  all[now < 0 ? 0 : now + step]?.focus();
};

const point = (next) => {
  key?.removeAttribute('data-cursor');
  key = next;
  key.setAttribute('data-cursor', '');
};
const show = (next, row, column) => {
  page = next;
  for (const other of osk.children) other.hidden = other !== page;
  const keys = page.children[row].children;
  point(keys[Math.min(column, keys.length - 1)]);
};
const place = (element) => [...element.parentElement.children].indexOf(element);
const shift = (on) => {
  osk.toggleAttribute('data-upper', on);
  for (const { firstChild: letter } of osk.querySelectorAll('button:not([data-do])')) {
    const text = on ? letter.data.toUpperCase() : letter.data.toLowerCase();
    if (text.length === 1) letter.data = text; // There is no capital ß.
  }
};
const open = (next) => {
  field = next;
  field.inputMode = 'none'; // Or the system may show its own.
  osk.hidden = false;
  shift(false);
  show(osk.firstElementChild, 1, 0);
  field.scrollIntoView({ block: 'nearest' });
};
const close = () => {
  field.removeAttribute('inputmode');
  field = undefined;
  osk.hidden = true;
};
const caret = (step) => {
  const to = Math.max(0, field.selectionStart + step);
  field.setSelectionRange(to, to);
};
const sideways = (step) => {
  const row = key.parentElement.children;
  point(row[(place(key) + step + row.length) % row.length]);
};
const upOrDown = (row) => {
  const middle = (element) => { const { left, right } = element.getBoundingClientRect(); return (left + right) / 2; };
  const away = (element) => Math.abs(middle(element) - middle(key));
  if (row) point([...row.children].reduce((best, other) => (away(other) < away(best) ? other : best)));
};
const DO = {
  'focus-up': () => walk(-1),
  'focus-down': () => walk(1),
  accept: () => {
    const now = document.activeElement;
    if (!stops().includes(now)) walk(1);
    else if (isText(now)) open(now);
    else now.click();
  },
  'osk-up': () => upOrDown(key.parentElement.previousElementSibling),
  'osk-down': () => upOrDown(key.parentElement.nextElementSibling),
  'osk-left': () => sideways(-1),
  'osk-right': () => sideways(1),
  'osk-press': () => {
    if (key.dataset.do) return DO[key.dataset.do]();
    document.execCommand('insertText', false, key.textContent);
    shift(false);
  },
  'osk-close': close,
  'osk-backspace': () => document.execCommand('delete'),
  'osk-space': () => document.execCommand('insertText', false, ' '),
  'osk-caret-left': () => caret(-1),
  'osk-caret-right': () => caret(1),
  'osk-shift': () => shift(!osk.hasAttribute('data-upper')),
  'osk-page': () => show(page.nextElementSibling ?? osk.firstElementChild, place(key.parentElement), place(key)),
  'osk-enter': () => field.form.requestSubmit(),
};

const pads = () => [...navigator.getGamepads?.() ?? []].filter((pad) => pad?.connected);
/** Of all controllers together, because Steam may show one as two. */
const heldOn = (found) => {
  const held = new Set();
  for (const { buttons, axes: [x = 0, y = 0] } of found) {
    buttons.forEach(({ pressed }, index) => { if (pressed) held.add(BUTTONS[index]); });
    if (Math.hypot(x, y) > .5) held.add(Math.abs(x) > Math.abs(y) ? (x < 0 ? 'left' : 'right') : (y < 0 ? 'up' : 'down'));
  }
  return held;
};
/** When each held button acts again. Without it, as on a new page, what is held has to be let go first. */
let due;
let frame, actedAt = -Infinity;
const poll = (now) => {
  const found = pads();
  const before = document.hasFocus() ? due : undefined;
  due = {};
  for (const name of heldOn(found)) {
    due[name] = before ? before[name] ?? now : Infinity;
    if (due[name] > now) continue;
    const [action, repeats] = PAD[field ? 'osk' : 'page'][name] ?? [];
    due[name] = repeats ? now + (name in before ? ${REPEAT_MS} : ${REPEAT_DELAY_MS}) : Infinity;
    actedAt = performance.now();
    wake();
    DO[action]?.();
  }
  frame = found.length ? requestAnimationFrame(poll) : undefined;
};
const wake = () => {
  root.dataset.ui ||= 'handheld';
  root.dataset.pad = '';
};
const start = () => { if (pads().length) frame ??= requestAnimationFrame(poll); };
addEventListener('gamepadconnected', () => { wake(); start(); });
start();

/** Steam Input can send Enter along with A, for one. The controller alone speaks then. */
let isEcho = false;
addEventListener('keydown', (event) => {
  if (!event.repeat) isEcho = performance.now() - actedAt < 80 || (due && [...heldOn(pads())].some((name) => !(name in due)));
  if (isEcho) event.preventDefault();
  else delete root.dataset.pad;
}, true);
/** The layout for a mouse is no use to somebody who logs in with a controller. */
addEventListener('submit', ({ target }) => {
  if ('pad' in root.dataset && root.dataset.ui === 'handheld' && !target.action.includes('?')) target.action += '?ui=handheld';
});
addEventListener('pointerdown', ({ target }) => {
  delete root.dataset.pad;
  if (!osk?.contains(target)) field?.removeAttribute('inputmode');
});
addEventListener('click', ({ target, isTrusted }) => {
  if (field && isTrusted && !osk.contains(target)) close(); // A finger gets the keyboard of the system.
});
addEventListener('focusin', ({ target }) => {
  if (!field || target === field) return;
  close();
  if (isText(target)) open(target);
});
osk?.addEventListener('mousedown', (event) => event.preventDefault()); // The field keeps the focus.
osk?.addEventListener('click', ({ target }) => {
  if (!target.matches('button, kbd')) return;
  point(target.closest('button'));
  DO['osk-press']();
});`;
