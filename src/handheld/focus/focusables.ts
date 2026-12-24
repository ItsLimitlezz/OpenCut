// Finds what can take focus inside a root and moves focus between the results.
import { nextFocus, type Dir, type Rect } from './nextFocus';

const FOCUSABLE = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[tabindex]:not([tabindex="-1"])',
  // Roving-tabindex lists keep all but one item at -1; the pad reaches them all.
  '[role="option"]', '[role^="menuitem"]', '[role="tab"]', '[role="slider"]', '[role="button"]',
].join(',');

export function isVisible(el: Element): boolean {
  return el.isConnected && el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length > 0;
}

function canFocus(el: HTMLElement): boolean {
  return !el.matches(':disabled,[aria-disabled="true"],[inert] *,input[type="hidden"]') && isVisible(el);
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

const intersects = (a: Rect, b: Rect): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

let marked: HTMLElement | null = null;
let padInUse = false;
/** Where focus last was, for when the focused element disappears. */
let lastRect: Rect | null = null;

/** Programmatic focus may not match :focus-visible, so the ring hangs on an attribute. Touch needs none. */
export function markFocus(el: HTMLElement | null): void {
  const next = padInUse ? el : null;
  if (marked !== next) marked?.removeAttribute('data-hh-focus');
  marked = next;
  next?.setAttribute('data-hh-focus', '');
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
  lastRect = el.getBoundingClientRect();
}

export function focusFirst(root: HTMLElement): boolean {
  const target = root.querySelector<HTMLElement>('[data-hh-autofocus]') ?? focusablesIn(root)[0];
  if (target) focusElement(target);
  return !!target;
}

/** The focused element inside `root`, if there is one that can still be seen. */
export function focusedIn(root: HTMLElement): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && root.contains(active) && isVisible(active)
    ? active : null;
}

export function moveFocusIn(root: HTMLElement, dir: Dir): boolean {
  const from = focusedIn(root);
  const origin = from?.getBoundingClientRect() ?? lastRect;
  if (!origin) return focusFirst(root);
  const known = new Map<Element, Element | null>();
  const targets: HTMLElement[] = [];
  const rects: Rect[] = [];
  for (const el of focusablesIn(root)) {
    if (el === from) continue;
    const rect = el.getBoundingClientRect();
    const scroller = scrollerOf(el, HIDES_CONTENT, known);
    // Items scrolled out of view count only from inside their own list. Seen
    // from outside, they would sit on top of whatever is really there.
    if (scroller && !(from && scroller.contains(from)) && !intersects(rect, scroller.getBoundingClientRect())) continue;
    targets.push(el);
    rects.push(rect);
  }
  const index = nextFocus(origin, rects, dir);
  if (index >= 0) {
    focusElement(targets[index]!);
    return true;
  }
  // Nothing that way: focus stays, unless it was lost and has to land somewhere.
  return from ? false : focusFirst(root);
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
