import assert from 'node:assert/strict';
import { nextFocus, type Dir, type Rect } from './nextFocus';
import { keyInNextRow, nextPage, oskPages, oskRows } from '../osk/oskLayouts';

const box = (left: number, top: number, width = 40, height = 40): Rect => ({ left, top, right: left + width, bottom: top + height });
const go = (from: Rect, candidates: Record<string, Rect>, dir: Dir): string | null =>
  Object.keys(candidates)[nextFocus(from, Object.values(candidates), dir)] ?? null;

const grid = { nw: box(0, 0), n: box(50, 0), ne: box(100, 0), w: box(0, 50), e: box(100, 50), sw: box(0, 100), s: box(50, 100), se: box(100, 100) };
const center = box(50, 50);
assert.deepEqual((['up', 'down', 'left', 'right'] as const).map((dir) => go(center, grid, dir)), ['n', 's', 'w', 'e']);
assert.equal(go(box(0, 0), { below: box(0, 60) }, 'up'), null, 'the edge stays put instead of wrapping');
assert.equal(nextFocus(center, [], 'up'), -1);

// Uneven rows, as in a toolbar above a list.
assert.equal(go(box(300, 0), { list: box(0, 60, 1000, 40), far: box(300, 300) }, 'down'), 'list');
assert.equal(go(box(0, 60, 1000, 40), { a: box(0, 0), mid: box(480, 0), z: box(960, 0) }, 'up'), 'mid', 'a wide row leads to what is above its middle');
assert.equal(go(box(0, 0), { neighbour: box(50, 6), below: box(0, 200) }, 'down'), 'below', 'a slightly lower neighbour is not "down"');
assert.equal(go(box(0, 0), { straight: box(0, 200), diagonal: box(45, 60) }, 'down'), 'diagonal', 'near and slightly aside beats far and straight');
assert.equal(go(box(0, 0), { straight: box(200, 0), diagonal: box(60, 45) }, 'right'), 'straight', 'but a row is followed to its end');
assert.equal(go(box(0, 0), { straight: box(100, 0), diagonal: box(60, 120) }, 'right'), 'straight');

// A card with a button inside it.
const card = box(0, 0, 200, 100);
assert.equal(go(card, { inside: box(150, 10) }, 'right'), 'inside');
assert.equal(go(box(150, 10), { card }, 'left'), 'card');

// Keyboard rows of different widths line up by position.
const letters = oskRows('letters', false);
const bottom = letters.length - 1;
assert.deepEqual(keyInNextRow(letters, bottom - 1, 9, 1), [bottom, 7], 'the last letter leads to the last key');
assert.deepEqual(keyInNextRow(letters, bottom - 1, 4, 1), [bottom, 2], 'the middle leads to the space bar');
assert.deepEqual(keyInNextRow(letters, 0, 3, -1), [0, 3]);
assert.deepEqual(keyInNextRow(letters, bottom, 0, 1), [bottom, 0]);
assert.equal(oskRows('letters', true)[1]![0]!.text, 'Q');
assert.equal(oskRows('accents', true)[2]!.at(-1)!.text, 'ß', 'a letter without a capital stays itself');
assert.equal(oskPages('ru')[0], 'cyrillic');
const pages = oskPages('en');
assert.deepEqual([nextPage(pages, 'letters'), nextPage(pages, 'accents')], ['symbols', 'letters']);
for (const page of ['letters', 'cyrillic', 'symbols', 'accents'] as const) {
  const ids = oskRows(page, false).flat().map((key) => key.id);
  assert.equal(new Set(ids).size, ids.length, `${page} has no key twice`);
}

console.log('nextFocus.verify: directional focus and keyboard rows go where the eye expects');
