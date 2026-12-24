// Finds what can take focus inside a root and moves focus between the results.
import { t } from '../../i18n/locale';
import { nextFocus, type Dir, type Rect } from './nextFocus';

const FOCUSABLE = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[tabindex]:not([tabindex="-1"])',
  // Roving-tabindex lists keep all but one item at -1; the pad reaches them all.
  '[role="option"]', '[role^="menuitem"]', '[role="tab"]', '[role="slider"]', '[role="button"]',
  // Plain text to the desktop: a word that is chosen cuts itself out of the video, or takes the playhead there.
  '.cc-tx-word',
].join(',');

export function isVisible(el: Element): boolean {
  return el.isConnected && el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0;
}

/** The frame around the picture and its handles are dragged with a finger or a mouse; A does nothing on them. */
const POINTER_ONLY = '.cc-preview-transform-overlay,.cc-preview-transform-overlay *';

function canFocus(el: HTMLElement): boolean {
  return !el.matches(`:disabled,[aria-disabled="true"],[inert] *,input[type="hidden"],${POINTER_ONLY}`) && isVisible(el);
}

export function focusablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(canFocus);
}

const overflows = (el: Element, how: RegExp): boolean => {
  const { overflowX, overflowY } = getComputedStyle(el);
  return how.test(overflowX + overflowY);
};
const SCROLLS = /auto|scroll/;
/** The handheld timeline moves its content by itself inside `overflow: clip`. */
const HIDES_CONTENT = /auto|scroll|clip/;

/** The ancestor of `el` that hides what does not fit, looked up once per container within a move. */
function scrollerOf(el: Element, how: RegExp, known = new Map<Element, Element | null>()): Element | null {
  const parent = el.parentElement;
  if (!parent) return null;
  if (!known.has(parent)) known.set(parent, overflows(parent, how) ? parent : scrollerOf(parent, how, known));
  return known.get(parent)!;
}

/** The part of `a` inside `b`, if any. */
function overlap(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.left, b.left), right = Math.min(a.right, b.right);
  const top = Math.max(a.top, b.top), bottom = Math.min(a.bottom, b.bottom);
  return left < right && top < bottom ? { left, top, right, bottom } : null;
}

let marked: HTMLElement | null = null;
let padInUse = false;
export const isPadInUse = (): boolean => padInUse;
/** Where focus last was, for when the focused element disappears. */
let lastRect: Rect | null = null;
let lastParents: readonly Element[] = [];
let released = false;
/** Let go of focus on purpose: it is found again by the next press, not by itself. */
export function releaseFocus(el: HTMLElement): void {
  el.blur();
  released = true;
}
/** A dialog that opens before it has anything to choose takes focus itself. */
export const isFocusLost = (): boolean => !released && !!document.activeElement?.matches('body, dialog');

/** Notes where focus is, and shows it. Programmatic focus may not match :focus-visible, so the ring hangs on an attribute. Touch needs none. */
export function markFocus(el: HTMLElement | null): void {
  const next = padInUse ? el : null;
  if (marked !== next) marked?.removeAttribute('data-hh-focus');
  marked = next;
  next?.setAttribute('data-hh-focus', '');
  if (!el) return;
  lastRect = el.getBoundingClientRect();
  released = false;
  const parents: Element[] = [];
  for (let node = el.parentElement; node; node = node.parentElement) parents.push(node);
  lastParents = parents;
}

/** Switches the ring with the way the user is working: pad on, touch off. */
export function setPadInUse(inUse: boolean): void {
  if (padInUse === inUse) return;
  padInUse = inUse;
  const active = document.activeElement;
  markFocus(active instanceof HTMLElement && active !== document.body ? active : null);
}

export function focusElement(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  if (document.activeElement !== el) {
    // A role without a tabindex cannot take focus until it is given one.
    el.tabIndex = -1;
    el.focus({ preventScroll: true });
  }
  el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  markFocus(el);
}

export function isCloseButton(el: HTMLElement): boolean {
  const label = t('关闭');
  return el.title === label || el.getAttribute('aria-label') === label;
}

export function focusFirst(root: HTMLElement): boolean {
  const all = focusablesIn(root);
  // A dialog's close button often comes first; starting there, the next A would throw the dialog away.
  const target = all.find((el) => el.hasAttribute('data-hh-autofocus')) ?? all.find((el) => !isCloseButton(el)) ?? all[0];
  if (target) focusElement(target);
  return !!target;
}

interface Target { readonly el: HTMLElement; readonly rect: Rect }

/** More than a screen away. A long transcript has thousands of words, and only the closest matter for one step. */
const isFar = ({ left, right, top, bottom }: Rect): boolean =>
  bottom < -innerHeight || top > 2 * innerHeight || right < -innerWidth || left > 2 * innerWidth;

/** What focus can go to from `from`, near the screen or anywhere. */
function targetsIn(root: HTMLElement, from: HTMLElement | null, near: boolean): Target[] {
  const known = new Map<Element, Element | null>();
  const targets: Target[] = [];
  for (const el of root.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    if (el === from) continue;
    const rect = el.getBoundingClientRect();
    if ((near && isFar(rect)) || !canFocus(el)) continue;
    const scroller = scrollerOf(el, HIDES_CONTENT, known);
    const inside = !scroller || (from && scroller.contains(from));
    // Of a list seen from outside only what shows counts. The rest would sit on
    // top of whatever is really there.
    const shown = inside ? rect : overlap(rect, scroller.getBoundingClientRect());
    if (shown) targets.push({ el, rect: shown });
  }
  return targets;
}

const gap = (a: Rect, b: Rect): number =>
  Math.max(0, a.left - b.right, b.left - a.right) + Math.max(0, a.top - b.bottom, b.top - a.bottom);

/** Focus after its element went away: the nearest control that is left, if focus was in `root` before. */
export function focusNearLast(root: HTMLElement): boolean {
  const from = lastRect;
  if (!from || !lastParents.includes(root)) return focusFirst(root);
  let best: HTMLElement | null = null;
  let bestGap = Infinity;
  for (const { el, rect } of targetsIn(root, null, true)) {
    const distance = gap(rect, from);
    if (distance < bestGap) [best, bestGap] = [el, distance];
  }
  if (best) focusElement(best);
  return !!best || focusFirst(root);
}

/** The focused element inside `root`, if there is one that can still be seen. */
export function focusedIn(root: HTMLElement): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && active !== root && root.contains(active) && isVisible(active)
    ? active : null;
}

export function moveFocusIn(root: HTMLElement, dir: Dir): boolean {
  const from = focusedIn(root);
  const origin = from?.getBoundingClientRect() ?? lastRect;
  if (!origin) return focusFirst(root);
  // The rest of a list comes before what is around it: a footer below the list
  // is nearer than the rows that are still to be scrolled in, and would hide them.
  const list = from && scrollerAlong(from, dir);
  const near = targetsIn(root, from, true);
  let all: Target[] | null = null;
  for (const within of list && root.contains(list) ? [list, root] : [root]) {
    for (const find of [() => near, () => all ??= targetsIn(root, from, false)]) {
      const targets = within === root ? find() : find().filter(({ el }) => within.contains(el));
      const index = nextFocus(origin, targets.map(({ rect }) => rect), dir);
      if (index < 0) continue;
      focusElement(targets[index]!.el);
      return true;
    }
  }
  // Nothing that way: focus stays, unless it was lost and has to land somewhere.
  return from ? false : focusNearLast(root);
}

/** The container around `el` that has more to show in this direction. */
function scrollerAlong(el: Element, dir: Dir): Element | null {
  const vertical = dir === 'up' || dir === 'down';
  let scroller = scrollerOf(el, SCROLLS);
  while (scroller && !hasMore(scroller, vertical, dir === 'up' || dir === 'left')) scroller = scrollerOf(scroller, SCROLLS);
  return scroller;
}

function hasMore(el: Element, vertical: boolean, back: boolean): boolean {
  const at = vertical ? el.scrollTop : el.scrollLeft;
  const end = vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
  return back ? at > 1 : at < end - 1;
}

/** `el` or the nearest container around it with more to show. */
function scrollableAt(el: Element | null): Element | null {
  let target = el && !overflows(el, SCROLLS) ? scrollerOf(el, SCROLLS) : el;
  while (target && target.scrollHeight <= target.clientHeight) target = scrollerOf(target, SCROLLS);
  return target;
}

export function scrollIn(root: HTMLElement, amount: number): void {
  const { left, right, top, bottom } = root.getBoundingClientRect();
  // From a header or a tab, the stick scrolls what is in the middle of the panel.
  const target = scrollableAt(focusedIn(root))
    ?? scrollableAt(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
  target?.scrollBy({ top: amount });
}
