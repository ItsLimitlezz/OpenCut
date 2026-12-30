// The page of "Choose what to share". It works with a mouse, a finger, the keyboard and a controller.
import './page.css';
import { nextFocus, type Dir } from '../../src/handheld/focus/nextFocus.ts';
import { startGamepadLoop } from '../../src/handheld/gamepad/gamepadLoop.ts';
import type { ShareItem, SharePickerBridge } from './contract.ts';

declare global {
  interface Window { readonly sharePicker: SharePickerBridge }
}

/** Somebody who presses a button again and again in the editor must not share a screen before they have seen this window. */
const TOO_SOON_MS = 500;
const STICK_THRESHOLD = 0.5;

const at = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const picker = window.sharePicker;
const root = document.documentElement;
const list = at('list');
const share = at<HTMLButtonElement>('share');
const cancel = at<HTMLButtonElement>('cancel');
const sound = at('sound').querySelector('input')!;
const groups = { screen: at('screens'), window: at('windows') };

let chosen: string | null = null;
let shownAt = Infinity;

const cards = (): HTMLElement[] => [...list.querySelectorAll<HTMLElement>('.card')];

function select(id: string | null): void {
  chosen = id;
  for (const card of cards()) card.setAttribute('aria-checked', String(card.dataset.id === id));
  share.disabled = id === null;
}

function finish(): void {
  if (chosen !== null && performance.now() - shownAt >= TOO_SOON_MS) picker.choose(chosen, !at('sound').hidden && sound.checked);
}

function image(source: string, className = ''): HTMLImageElement {
  const element = new Image();
  element.src = source;
  element.alt = '';
  element.className = className;
  element.draggable = false;
  return element;
}

function cardFor({ id, title, picture, icon }: ShareItem): HTMLElement {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'card';
  card.dataset.id = id;
  card.title = title;
  card.setAttribute('role', 'radio');
  const frame = document.createElement('div');
  frame.className = 'picture';
  if (picture) frame.append(image(picture));
  else if (icon) frame.append(image(icon, 'icon'));
  const name = document.createElement('div');
  name.className = 'name';
  if (icon) name.append(image(icon));
  const text = document.createElement('span');
  text.textContent = title;
  name.append(text);
  card.append(frame, name);
  card.addEventListener('click', ({ detail }) => {
    // Enter and A press the same card a second time to go on. For a mouse that is the double click.
    if (detail === 0 && chosen === id) finish();
    else select(id);
  });
  card.addEventListener('dblclick', finish);
  return card;
}

function show(items: readonly ShareItem[], nothing: string): void {
  const focused = (document.activeElement as HTMLElement | null)?.dataset.id;
  for (const [kind, group] of Object.entries(groups)) {
    const own = items.filter((item) => item.kind === kind);
    group.hidden = own.length === 0;
    group.querySelector('div')!.replaceChildren(...own.map(cardFor));
  }
  at('status').textContent = items.length ? '' : nothing;
  select(items.some(({ id }) => id === chosen) ? chosen : null);
  if (document.activeElement === document.body) (cards().find((card) => card.dataset.id === focused) ?? cards()[0] ?? cancel).focus();
  if (shownAt === Infinity) shownAt = performance.now();
}

function move(dir: Dir): void {
  const now = document.activeElement as HTMLElement;
  const stops = [...cards(), sound, cancel, share].filter((element) => element.checkVisibility() && !element.matches(':disabled'));
  if (!stops.includes(now)) return stops[0]?.focus();
  // What the list hides below its edge lies behind the buttons on the screen, but comes before them.
  const inList = list.contains(now);
  const zones = [stops.filter((element) => list.contains(element) === inList)];
  if (dir === 'up' || dir === 'down') zones.push(stops.filter((element) => list.contains(element) !== inList));
  for (const zone of zones) {
    const next = zone[nextFocus(now.getBoundingClientRect(), zone.map((element) => element.getBoundingClientRect()), dir)];
    if (!next) continue;
    // Down from the last row goes on with what was chosen, wherever that button is.
    if (inList && !list.contains(next) && !share.disabled) return share.focus();
    next.focus();
    return next.scrollIntoView({ block: 'nearest' });
  }
}

const ARROWS: Readonly<Record<string, Dir>> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

document.addEventListener('keydown', (event) => {
  root.dataset.keys = '';
  const dir = ARROWS[event.key];
  if (dir) move(dir);
  else if (event.key === 'Escape') picker.cancel();
  // A key that is held down would press a card twice.
  else if (!event.repeat || event.key === 'Tab') return;
  event.preventDefault();
});
document.addEventListener('pointerdown', () => { delete root.dataset.keys; });

// The left stick moves too. The editor uses it for the playhead, so the shared loop knows no direction for it.
const DIRECTIONS = [[12, 1, -1], [13, 1, 1], [14, 0, -1], [15, 0, 1]] as const;
navigator.getGamepads = () => Navigator.prototype.getGamepads.call(navigator).map((pad) => {
  if (!pad) return null;
  const buttons = pad.buttons.map(({ pressed, value }) => ({ pressed, value }));
  for (const [button, axis, sign] of DIRECTIONS) {
    if ((pad.axes[axis] ?? 0) * sign > STICK_THRESHOLD) buttons[button] = { pressed: true, value: 1 };
  }
  return { index: pad.index, connected: pad.connected, axes: [], buttons } as unknown as Gamepad;
});
startGamepadLoop({
  swapSticks: () => false,
  isTyping: () => false,
  onEvent: (event) => {
    if (event.kind !== 'press' && event.kind !== 'repeat') return;
    root.dataset.keys = '';
    const { button } = event;
    if (button === 'up' || button === 'down' || button === 'left' || button === 'right') move(button);
    else if (event.kind === 'repeat') return;
    else if (button === 'a') (document.activeElement as HTMLElement).click();
    else if (button === 'b') picker.cancel();
  },
});

share.addEventListener('click', finish);
cancel.addEventListener('click', () => picker.cancel());

async function start(): Promise<void> {
  const { lang, texts, hasSound } = await picker.describe();
  root.lang = lang;
  document.title = texts.title;
  at('title').textContent = texts.title;
  at('note').textContent = texts.note;
  at('status').textContent = texts.searching;
  groups.screen.querySelector('h2')!.textContent = texts.screens;
  groups.window.querySelector('h2')!.textContent = texts.windows;
  at('sound').hidden = !hasSound;
  at('sound').querySelector('span')!.textContent = texts.sound;
  share.textContent = texts.share;
  cancel.textContent = texts.cancel;

  const refresh = async (): Promise<void> => show(await picker.list(), texts.nothing);
  await refresh();
  // Somebody may have gone to open the window that they want to share.
  let wasAway = false;
  window.addEventListener('blur', () => { wasAway = true; });
  window.addEventListener('focus', () => {
    if (wasAway) void refresh();
    wasAway = false;
  });
}
void start();
