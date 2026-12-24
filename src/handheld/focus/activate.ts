// What A does to the focused control, and what left/right does to a slider.
import { t } from '../../i18n/locale';
import { pickOption, promptDialog, type PickerOption } from '../dialogs/dialogs';
import { openOsk } from '../osk/oskStore';
import { isTextField, sendKey, setFieldValue } from './fields';
import { focusedIn } from './focusables';
import { focusRoot, hasOverlay, moveFocus, settleFocus } from './scopes';

function accessibleName(el: HTMLInputElement | HTMLSelectElement): string {
  return el.getAttribute('aria-label') ?? (el.title || (el.labels?.[0]?.firstChild?.textContent ?? '').trim());
}

const commit = (el: HTMLElement): boolean => el.dispatchEvent(new Event('change', { bubbles: true }));

export async function openSelect(select: HTMLSelectElement): Promise<void> {
  const options = [...select.options].filter((option) => !option.hidden).map((option): PickerOption => {
    const group = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement : null;
    return { value: option.value, label: option.label, group: group?.label, disabled: option.disabled || !!group?.disabled };
  });
  const value = await pickOption(accessibleName(select), options, select.value);
  if (value === null || value === select.value || !select.isConnected) return;
  setFieldValue(select, value);
  commit(select);
}

/** The native color and date pickers cannot be driven by a pad; the value itself can be typed. */
async function openPicker(input: HTMLInputElement): Promise<void> {
  const date = input.type === 'date';
  const name = accessibleName(input);
  const entered = await promptDialog(date ? `${name} (YYYY-MM-DD)` : name || t('颜色（十六进制）'), input.value);
  const typed = (date ? /^\d{4}-\d\d-\d\d$/ : /^#?[\da-f]{6}$/i).exec(entered?.trim() ?? '')?.[0].toLowerCase();
  if (!typed || !input.isConnected) return;
  setFieldValue(input, date ? typed : `#${typed.replace('#', '')}`);
  commit(input);
}

export function activateFocused(): void {
  const el = focusedIn(focusRoot());
  // Something opened by itself, or focus was lost: show where it is before anything is chosen.
  if (!el) settleFocus();
  else if (el instanceof HTMLSelectElement) void openSelect(el);
  else if (el instanceof HTMLInputElement && (el.type === 'color' || el.type === 'date')) void openPicker(el);
  else if (isTextField(el)) openOsk(el);
  // Left and right change a slider, so they cannot leave it for the exact value and the keyframes beside it. A does.
  else if (el.matches('[type="range"],[role="slider"]')) moveFocus('right');
  else {
    // Some buttons answer Enter and not click (the inspector's number fields).
    // Other elements get only the click: with both, a toggle would flip twice.
    const native = el.matches('button,a,summary,input');
    if (!native || !sendKey(el, 'Enter')) el.click();
    // React renders what this opened after the current task.
    setTimeout(() => afterActivation(el));
  }
}

function afterActivation(opener: HTMLElement): void {
  const active = document.activeElement;
  // A rename or value editor that focused itself wants typing next. The agent's panel
  // starts on its message field too, but is as often opened to read the answer.
  if (active !== opener && isTextField(active) && !active.matches('.hh-sheet [data-hh-autofocus]')) return openOsk(active);
  if (hasOverlay() || !focusedIn(focusRoot())) settleFocus(opener);
}

/** Slow to start for fine changes; holding covers the whole range in about three seconds. */
const HELD_STEPS = 50;
const GESTURE_IDLE_MS = 400;
let endGesture: (() => void) | null = null;
let endTimer: ReturnType<typeof setTimeout> | undefined;

/** Finish a slider change, so that everything since it started is one undo step. */
export function endAdjustment(): void {
  clearTimeout(endTimer);
  endGesture?.();
  endGesture = null;
}

/** Left/right on a slider changes it instead of moving on. False: the control has no use for them. */
export function adjustFocused(dir: 'left' | 'right', held: boolean): boolean {
  const el = focusedIn(focusRoot());
  const sign = dir === 'right' ? 1 : -1;
  const key = dir === 'right' ? 'ArrowRight' : 'ArrowLeft';
  if (el?.getAttribute('role') === 'slider') return sendKey(el, key);
  if (!(el instanceof HTMLInputElement) || el.type !== 'range') return false;
  // Sliders open an undo group on keydown and close it on keyup, as with a keyboard.
  sendKey(el, key, { release: false });
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const step = Number(el.step) || (el.step === 'any' ? (max - min) / 100 : 1);
  const amount = held ? Math.max(1, Math.round((max - min) / HELD_STEPS / step)) * step : step;
  setFieldValue(el, String(Math.min(max, Math.max(min, el.valueAsNumber + sign * amount))));
  endGesture = () => {
    commit(el);
    if (el.isConnected) el.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
  };
  clearTimeout(endTimer);
  endTimer = setTimeout(endAdjustment, GESTURE_IDLE_MS);
  return true;
}

/** The editor's right-click menus, opened on the focused element. */
export function openContextMenu(): boolean {
  const el = focusedIn(focusRoot());
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, button: 2,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
  }));
  setTimeout(() => afterActivation(el));
  return true;
}
