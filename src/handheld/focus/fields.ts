// What kind of control an element is, and how to change its value so that
// React and native listeners both notice.
const NOT_TEXT = new Set([
  'button', 'checkbox', 'color', 'date', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

export type TextField = HTMLInputElement | HTMLTextAreaElement;

export function isTextField(target: EventTarget | null): target is TextField {
  const typed = target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && !NOT_TEXT.has(target.type));
  return typed && !target.readOnly && !target.disabled;
}

/** Set a control's value as the user would: React ignores a plain `el.value =`. */
export function setFieldValue(
  field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Press a key on one element. Only the element, its ancestors and React see it:
 * the editor's window-level shortcuts would take Enter for "split". Returns true
 * if something handled it.
 */
export function sendKey(target: HTMLElement, key: string, init: { shiftKey?: boolean; release?: boolean } = {}): boolean {
  const contain = (event: Event): void => event.stopPropagation();
  document.addEventListener('keydown', contain);
  document.addEventListener('keyup', contain);
  const options = { key, shiftKey: init.shiftKey, bubbles: true, cancelable: true };
  const handled = !target.dispatchEvent(new KeyboardEvent('keydown', options));
  if (init.release !== false && target.isConnected) target.dispatchEvent(new KeyboardEvent('keyup', options));
  document.removeEventListener('keydown', contain);
  document.removeEventListener('keyup', contain);
  return handled;
}
