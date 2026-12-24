// Writes with a controller on the keyboard of the pages before the editor, as somebody who sees the screen would.
import assert from 'node:assert/strict';
import type { PadButton } from '../../src/handheld/gamepad/stepPad.ts';

/** Runs in the page: what to press next on the way to this key. */
export function wayToKey(letter: string): PadButton {
  const board = document.querySelector('#osk > div:not([hidden])')!;
  const key = [...board.querySelectorAll('button:not([data-do])')].find((button) => button.textContent === letter);
  if (!key) return 'view';
  const [from, to] = [board.querySelector('[data-cursor]')!, key].map((element) => element.getBoundingClientRect()) as [DOMRect, DOMRect];
  if (Math.abs(from.top - to.top) > 2) return from.top < to.top ? 'down' : 'up';
  return Math.abs(from.left - to.left) < 2 ? 'a' : from.left < to.left ? 'right' : 'left';
}

export async function typeWithPad(text: string, press: (button: PadButton) => Promise<void>, way: (letter: string) => Promise<PadButton>): Promise<void> {
  for (const letter of text) {
    if (letter === ' ') { await press('y'); continue; }
    if (letter !== letter.toLowerCase()) await press('ls');
    for (let steps = 0, next: PadButton | undefined; next !== 'a'; steps += 1) {
      assert(steps < 40, 'the keyboard does not lead to a key');
      next = await way(letter);
      await press(next);
    }
  }
}
