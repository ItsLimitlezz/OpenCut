import { useEffect, useRef, type RefObject } from 'react';

const REACHABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href]';
/** The last one is on top. */
const dialogs: HTMLElement[] = [];

/**
 * Keeps the keyboard inside an open dialog: Tab goes round, Escape closes it, and nothing else gets to the
 * shortcuts of the editor behind it. No button has the focus at first, because such a dialog may appear while
 * somebody types. Afterwards the focus returns to where it was. The element needs tabIndex -1.
 */
export function useDialogKeyboard<Element extends HTMLElement = HTMLDivElement>(onClose: () => void, open = true): RefObject<Element | null> {
  const ref = useRef<Element>(null);
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    const dialog = ref.current;
    if (!open || !dialog) return;
    const before = document.activeElement as HTMLElement | null;
    const onKey = (event: KeyboardEvent) => {
      if (dialogs.at(-1) !== dialog) return;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        close.current();
      } else if (event.key === 'Tab') {
        event.preventDefault();
        const items = [...dialog.querySelectorAll<HTMLElement>(REACHABLE)];
        const at = items.indexOf(document.activeElement as HTMLElement);
        const next = event.shiftKey ? (at < 1 ? items.length : at) - 1 : (at + 1) % items.length;
        items[next]?.focus();
      }
    };
    dialogs.push(dialog);
    dialog.focus();
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      dialogs.splice(dialogs.indexOf(dialog), 1);
      before?.focus();
    };
  }, [open]);
  return ref;
}
