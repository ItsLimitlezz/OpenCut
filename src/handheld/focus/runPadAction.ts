import type { PadContext } from '../gamepad/padActions';
import type { PadEvent } from '../gamepad/stepPad';
import { isOskOpen } from '../osk/oskStore';
import { runOskAction } from '../osk/oskActions';
import { activateFocused, adjustFocused, endAdjustment, openContextMenu } from './activate';
import { scrollIn, setPadInUse } from './focusables';
import { dismissTopOverlay, forgetLayer, hasOverlay, heldLayer, moveFocus } from './scopes';

/** Pixels per poll at full deflection. */
const SCROLL_SPEED = 24;

/** The context to resolve events in: the keyboard, then open dialogs, then what the shell is showing. */
export function padContext(base: PadContext): PadContext {
  if (isOskOpen()) return 'osk';
  return heldLayer().overlay ? 'sheet' : base;
}

/**
 * Carries out everything that works the same on every screen: focus, choosing,
 * overlays, scrolling and typing. False means the shell has to handle it; for
 * `back` that means no overlay was open, so the sheet should close.
 */
export function runPadAction(action: string, e: PadEvent): boolean {
  setPadInUse(true);
  if (e.kind !== 'axis') forgetLayer();
  const adjusts = action === 'focus-left' || action === 'focus-right';
  if (!adjusts && e.kind !== 'axis') endAdjustment();
  if (action.startsWith('osk-')) return runOskAction(action);
  switch (action) {
    case 'focus-up': moveFocus('up'); return true;
    case 'focus-down': moveFocus('down'); return true;
    case 'focus-left':
    case 'focus-right': {
      const dir = action === 'focus-left' ? 'left' : 'right';
      if (adjustFocused(dir, e.kind === 'repeat')) return true;
      endAdjustment();
      moveFocus(dir);
      return true;
    }
    case 'accept': activateFocused(); return true;
    case 'context-menu': return openContextMenu();
    case 'back': return dismissTopOverlay();
    case 'scroll':
      if (e.kind === 'axis') scrollIn(heldLayer().root, e.value * SCROLL_SPEED);
      return true;
    // Changing sheets under an open dialog would strand it.
    case 'sheet-prev':
    case 'sheet-next':
    case 'quick-menu':
    case 'all-actions': return hasOverlay();
    default: return false;
  }
}
