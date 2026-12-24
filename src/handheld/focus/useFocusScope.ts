import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { focusElement, focusablesIn, focusedIn, focusFirst, isVisible } from './focusables';
import { pushScope } from './scopes';

/** Last focus per restoreKey. The index covers a scope that was rebuilt in between. */
const remembered = new Map<string, { element: HTMLElement; index: number }>();

/** Another project starts afresh: its first A must not land on the button that left the last one. */
export const forgetFocus = (): void => remembered.clear();

/**
 * Keep pad focus inside `ref` while `active`. Focus starts where it was the last
 * time a scope with this `restoreKey` was active, else on `[data-hh-autofocus]`
 * or the first control; when the scope ends, it goes back to where it came from.
 * `onDismiss` marks the scope as an overlay that B closes.
 */
export function useFocusScope(
  ref: RefObject<HTMLElement | null>,
  { active, restoreKey, onDismiss }: { active: boolean; restoreKey?: string; onDismiss?: () => void },
): void {
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; });
  const overlay = !!onDismiss;

  // Layout effect: its cleanup still finds the scope on the page and focus inside it.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!active || !root) return;
    const before = document.activeElement;
    const pop = pushScope({ root, dismiss: overlay ? () => dismiss.current?.() : undefined });
    if (!focusedIn(root)) {
      const last = restoreKey ? remembered.get(restoreKey) : undefined;
      const target = last && (root.contains(last.element) && isVisible(last.element)
        ? last.element : focusablesIn(root)[last.index]);
      if (target) focusElement(target);
      else focusFirst(root);
    }
    return () => {
      const last = focusedIn(root);
      if (last && restoreKey) remembered.set(restoreKey, { element: last, index: focusablesIn(root).indexOf(last) });
      pop();
      const lost = last || document.activeElement === document.body;
      // The main view had focus before it became the scope; there is nowhere to go back to.
      if (lost && !root.contains(before) && before instanceof HTMLElement && before !== document.body && isVisible(before)) focusElement(before);
    };
  }, [ref, active, restoreKey, overlay]);
}
