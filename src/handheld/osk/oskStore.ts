// Which text field the on-screen keyboard is typing into. The keyboard never
// takes DOM focus, so the field keeps its caret and its own key handling.
import type { TextField } from '../focus/fields';

let target: TextField | null = null;
let restoreInputMode: (() => void) | null = null;
const listeners = new Set<() => void>();

function set(next: TextField | null): void {
  if (next === target) return;
  target = next;
  for (const fn of listeners) fn();
}

export const oskTarget = (): TextField | null => target;
export const isOskOpen = (): boolean => target !== null;

export function subscribeOsk(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Ask the system not to raise its own keyboard for this field, until ours closes or moves on. */
export function claimKeyboard(field: TextField): void {
  restoreInputMode?.();
  const previous = field.getAttribute('inputmode');
  field.setAttribute('inputmode', 'none');
  restoreInputMode = () => {
    restoreInputMode = null;
    if (previous === null) field.removeAttribute('inputmode');
    else field.setAttribute('inputmode', previous);
  };
}

export function openOsk(field: TextField): void {
  claimKeyboard(field);
  if (document.activeElement !== field) field.focus();
  set(field);
}

export function closeOsk(): void {
  restoreInputMode?.();
  set(null);
}
