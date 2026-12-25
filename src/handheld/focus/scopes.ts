// Which part of the screen the pad is working in: the top overlay, then the
// open sheet, then the main view. Handheld parts register themselves; the
// desktop editor's own menus and dialogs are recognized on the page.
import {
  focusablesIn, focusedIn, focusElement, focusNearLast, isCloseButton, isFocusLost, isPadInUse, isVisible, moveFocusIn,
} from './focusables';
import type { Dir } from './nextFocus';
import { closeOsk, isOskOpen } from '../osk/oskStore';

export interface FocusScope {
  readonly root: HTMLElement;
  /** Set by handheld overlays: B calls this instead of sending Escape. */
  readonly dismiss?: () => void;
}

const scopes: FocusScope[] = [];

export function pushScope(scope: FocusScope): () => void {
  scopes.push(scope);
  forgetLayer();
  return () => {
    scopes.splice(scopes.indexOf(scope), 1);
    forgetLayer();
  };
}

const OVERLAYS = [
  'dialog[open]', '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[aria-modal="true"]',
  '.cc-chat-popover', '.cc-media-popover', '.cc-caption-style-menu', '.cc-track-create-menu',
  '.cc-tx-popover', '.cc-capedit-pop', '.cc-modal-backdrop',
  // Several dialogs and the clip menu carry no role, only an inline fixed box.
  '[style*="position: fixed"]',
].join(',');
/** Controls an element needs to count: a passing toast has only its close button. */
const minControls = (el: Element): number => (el.matches('[role="status"]') ? 2 : 1);

/** Cards with a dialog role can sit in the normal flow of a panel; only what floats is an overlay. */
function floats(el: Element): boolean {
  for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
    if (scopes.some((scope) => scope.root === node)) return false;
    if (/fixed|absolute/.test(getComputedStyle(node).position)) return true;
  }
  return false;
}

/** The desktop editor's topmost open menu or dialog. */
function foreignOverlay(): HTMLElement | null {
  const open = [...document.querySelectorAll<HTMLElement>(OVERLAYS)].filter((el) =>
    isVisible(el) && !scopes.some((scope) => el.contains(scope.root))
    && floats(el) && focusablesIn(el).length >= minControls(el));
  // Later in the document is on top: portals append, and a menu follows or sits inside what opened it.
  return open.at(-1) ?? null;
}

interface Layer { readonly root: HTMLElement; readonly overlay: boolean }

function topLayer(): Layer {
  const top = scopes.at(-1);
  if (top?.dismiss) return { root: top.root, overlay: true };
  const foreign = foreignOverlay();
  if (foreign) return { root: foreign, overlay: true };
  return { root: top?.root ?? document.body, overlay: false };
}

/** Is a dialog, menu or picker open above the current view? */
export const hasOverlay = (): boolean => topLayer().overlay;
export const focusRoot = (): HTMLElement => topLayer().root;

/** Finding overlays reads the whole page: milliseconds in a large project, too much for every report of a held stick. */
const HELD_LAYER_MS = 100;
let held: { layer: Layer; until: number } | null = null;

/** The top layer as it was at most a moment ago, for input that repeats on every poll. */
export function heldLayer(): Layer {
  const now = performance.now();
  if (!held || now >= held.until) held = { layer: topLayer(), until: now + HELD_LAYER_MS };
  return held.layer;
}

const watchers = new Set<() => void>();
/** `fn` runs whenever a menu or dialog may be about to open or close. */
export function watchLayer(fn: () => void): () => void {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

/** A button may open or close something; look again after it. */
export function forgetLayer(): void {
  held = null;
  for (const fn of watchers) fn();
}

// What to focus again when an overlay goes away.
const openers = new WeakMap<Element, HTMLElement>();

/** A menu can be replaced by what its item opened; the way back is then the one of the menu. */
function openerOf(overlay: Element): HTMLElement | null {
  for (let node: Element | null = overlay; node; node = node.parentElement) {
    const opener = openers.get(node);
    if (opener) return opener.isConnected ? opener : openerOf(opener);
  }
  return null;
}

/** Bring focus into the top layer after something opened or closed. */
export function settleFocus(opener?: HTMLElement | null): void {
  const { root } = topLayer();
  const active = document.activeElement;
  const from = opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
  if (from && !root.contains(from) && !openers.has(root)) openers.set(root, from);
  const inside = focusedIn(root);
  if (inside) focusElement(inside);
  else focusNearLast(root);
}

/** Long enough for whatever took the focused control away to put its own in place. */
const LOST_MS = 150;
let lostSince: number | null = null;

/** The focused control can go away or be disabled without an event; asked on every poll, so that A always has something to act on. */
export function keepFocus(now: number): void {
  if (!isPadInUse() || !isFocusLost() || isOskOpen()) lostSince = null;
  else if (lostSince === null) lostSince = now;
  else if (now - lostSince >= LOST_MS) {
    lostSince = null;
    settleFocus();
  }
}

export function moveFocus(dir: Dir): boolean {
  const { root, overlay } = topLayer();
  // An overlay that just opened takes focus on the first press, wherever that press points.
  if (overlay && !focusedIn(root)) {
    settleFocus();
    return true;
  }
  return moveFocusIn(root, dir);
}

/** Overlays without Escape support: their close button, their backdrop, or a press outside. */
function closeWithoutEscape(overlay: HTMLElement): void {
  const button = focusablesIn(overlay).find(isCloseButton);
  if (button) return button.click();
  const backdrop = [overlay, overlay.previousElementSibling, overlay.parentElement].find((el): el is HTMLElement => {
    if (!(el instanceof HTMLElement) || getComputedStyle(el).position !== 'fixed') return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= innerWidth && rect.height >= innerHeight;
  });
  const details = overlay.closest('details[open]');
  if (!backdrop && details) return details.removeAttribute('open');
  const outside = backdrop ?? document.body;
  for (const type of ['pointerdown', 'mousedown', 'click']) outside.dispatchEvent(new PointerEvent(type, { bubbles: true }));
}

function escape(overlay: HTMLElement): void {
  const opener = openerOf(overlay);
  // Any change inside means Escape did something, such as a warning about unsaved
  // work or a rename that was cancelled. Forcing the overlay shut would undo that.
  let reacted = false;
  const watcher = new MutationObserver(() => { reacted = true; });
  watcher.observe(overlay, { subtree: true, childList: true, characterData: true, attributes: true });
  const target = focusedIn(overlay) ?? overlay;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  setTimeout(() => {
    // A panel around a menu may use up the key for something else, such as clearing its selection.
    if (!reacted && isVisible(overlay) && topLayer().root === overlay) closeWithoutEscape(overlay);
    watcher.disconnect();
    setTimeout(() => {
      if (isVisible(overlay)) return;
      const { root } = topLayer();
      if (opener && root.contains(opener) && isVisible(opener) && !focusedIn(root)) focusElement(opener);
      else settleFocus();
    });
  });
}

/** Close the keyboard, handheld dialog or picker on top, if any; the desktop's own listen for Escape themselves. */
export function dismissOwnOverlay(): boolean {
  if (isOskOpen()) {
    closeOsk();
    return true;
  }
  const dismiss = scopes.at(-1)?.dismiss;
  dismiss?.();
  return !!dismiss;
}

/** Close the top menu or dialog, one layer per call. False: nothing was open, so B is free to close the sheet. */
export function dismissTopOverlay(): boolean {
  if (dismissOwnOverlay()) return true;
  const { root, overlay } = topLayer();
  if (overlay) escape(root);
  return overlay;
}
