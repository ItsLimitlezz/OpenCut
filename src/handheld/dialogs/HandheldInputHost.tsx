import { useEffect } from 'react';
import { getLocale, type Locale } from '../../i18n/locale';
import { openSelect } from '../focus/activate';
import { isTextField, type TextField } from '../focus/fields';
import { markFocus, setPadInUse } from '../focus/focusables';
import { dismissOwnOverlay } from '../focus/scopes';
import { OnScreenKeyboard } from '../osk/OnScreenKeyboard';
import { claimKeyboard, closeOsk, openOsk } from '../osk/oskStore';
import { DialogHost } from './DialogHost';
import '../focus/focus.css';

/** Written with an input method or script our keyboard does not have: a tap leaves these to the system. */
const NEEDS_SYSTEM_KEYBOARD: ReadonlySet<Locale> = new Set(['zh', 'ko', 'th']);

const CONTAINED = ['pointerdown', 'mousedown', 'focusin', 'focusout', 'scroll'] as const;

/**
 * Everything the input system draws, plus the touch side of it. The handheld
 * shell renders this once, last; nothing of it exists in the desktop layout.
 */
export function HandheldInputHost() {
  useEffect(() => {
    const touchedField = (event: Event): TextField | null => {
      const touch = event instanceof PointerEvent && event.pointerType === 'touch';
      return touch && !NEEDS_SYSTEM_KEYBOARD.has(getLocale()) && isTextField(event.target) ? event.target : null;
    };
    const onPointerDown = (event: PointerEvent): void => {
      // The pad closes menus with a synthetic press outside them.
      if (event.isTrusted) setPadInUse(false);
      // Before the tap focuses the field, or the system keyboard opens over ours.
      const field = touchedField(event);
      if (field) claimKeyboard(field);
    };
    const onClick = (event: MouseEvent): void => {
      const field = touchedField(event);
      if (field) openOsk(field);
    };
    // The native drop-down opens on mousedown, touch included, with rows too small to tap.
    const onMouseDown = (event: MouseEvent): void => {
      if (!(event.target instanceof HTMLSelectElement) || event.target.disabled) return;
      event.preventDefault();
      event.target.focus();
      void openSelect(event.target);
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (event.target instanceof HTMLElement) markFocus(event.target);
    };
    // Many of the editor's menus close on any press, scroll or focus outside them. A dialog
    // or picker opened from one belongs to it, so the menu must not hear about those.
    const contain = (event: Event): void => {
      const to = event instanceof FocusEvent && event.type === 'focusout' ? event.relatedTarget : event.target;
      if (to instanceof Element && to.closest('.hh-dialog-backdrop')) event.stopImmediatePropagation();
    };
    // A real Escape key closes our overlays too, and only them: dialogs behind also listen for it.
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !event.isTrusted || !dismissOwnOverlay()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('keydown', onKeyDown, true);
    for (const type of CONTAINED) window.addEventListener(type, contain, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('click', onClick, true);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('keydown', onKeyDown, true);
      for (const type of CONTAINED) window.removeEventListener(type, contain, true);
      markFocus(null);
      closeOsk();
    };
  }, []);
  return (
    <>
      <DialogHost />
      <OnScreenKeyboard />
    </>
  );
}
