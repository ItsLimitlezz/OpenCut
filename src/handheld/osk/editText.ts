// Edits the focused field the way typing would: undoable, and seen by React.
import { sendKey, setFieldValue, type TextField } from '../focus/fields';

type Edit = 'insertText' | 'delete' | 'insertLineBreak';

/** execCommand keeps the field's own undo and fires a real `input` event; the setter covers the rest. */
function edit(field: TextField, command: Edit, text = ''): void {
  if (document.activeElement !== field) field.focus();
  if (document.execCommand(command, false, text)) return;
  // Number and email fields have no caret position; they are edited at the end.
  const end = field.selectionEnd ?? field.value.length;
  let start = field.selectionStart ?? end;
  if (command === 'delete' && start === end) start = Math.max(0, start - 1);
  const inserted = command === 'insertLineBreak' ? '\n' : text;
  setFieldValue(field, field.value.slice(0, start) + inserted + field.value.slice(end));
  if (field.selectionStart !== null) field.setSelectionRange(start + inserted.length, start + inserted.length);
}

export const typeText = (field: TextField, text: string): void => edit(field, 'insertText', text);
export const backspace = (field: TextField): void => edit(field, 'delete');

/** Enter belongs to the field first (send, save, commit), then to the form or a new line. */
export function pressEnter(field: TextField, shiftKey: boolean): void {
  if (sendKey(field, 'Enter', { shiftKey }) || !field.isConnected) return;
  if (field instanceof HTMLInputElement) field.form?.requestSubmit();
  else edit(field, 'insertLineBreak');
}

/** Arrows go to the field first too: number fields and suggestion lists use them. */
export function moveCaret(field: TextField, dir: 'left' | 'right'): void {
  if (sendKey(field, dir === 'left' ? 'ArrowLeft' : 'ArrowRight')) return;
  getSelection()?.modify('move', dir === 'left' ? 'backward' : 'forward', 'character');
}
