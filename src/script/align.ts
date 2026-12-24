import type { ParsedRun } from './parse';

/** Enough for every recording, except for hours of the same few words with a text that does not match. */
const MAX_STATES = 1_000_000;

export interface SpokenWord { readonly text: string; readonly deleted: boolean }

const LETTERS = /[\p{L}\p{N}]/u;
const lettersOf = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Which words of a sentence are kept, given its edited text. Case and punctuation may differ.
 *
 * read_script leaves deleted words out, so the text may miss them, and it may name them again, which
 * restores them. Words missing at the end are deleted. Where the text can be read in several ways
 * ("no, no, no"), the one counts that restores the fewest words and misses the fewest at the end.
 *
 * Returns the part of the text that is not what was spoken, if there is one.
 */
export function alignSentence(words: readonly SpokenWord[], runs: readonly ParsedRun[]): boolean[] | ParsedRun {
  // The letters of the text without anything between them, and for each of them the run it is in.
  let text = '';
  const runAt: ParsedRun[] = [];
  // What stands before each letter and at the end, such as a dash.
  const marks = new Map<number, ParsedRun[]>();
  for (const run of runs) {
    for (const [part] of run.text.toLowerCase().matchAll(/[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu)) {
      if (part.search(LETTERS) < 0) {
        const before = marks.get(text.length) ?? [];
        before.push({ ...run, text: part });
        marks.set(text.length, before);
      } else {
        text += part;
        for (let count = part.length; count > 0; count--) runAt.push(run);
      }
    }
  }

  const spoken = words.map((word) => ({ ...word, letters: lettersOf(word.text) }));
  // A state is a number of words and the length of the text that they cover. Each state leads to
  // those one word later, first to the ones that need no restored and no missing word.
  const width = text.length + 1;
  const goal = spoken.length * width + text.length;
  const cameFrom = new Map<number, number>();
  let now: Array<[state: number, before: number]> = [[0, -1]];
  let later: typeof now = [];
  let farthest = 0;
  while (!cameFrom.has(goal)) {
    if (!now.length) [now, later] = [later.reverse(), []];
    if (!now.length || cameFrom.size > MAX_STATES) return runAt[Math.min(farthest, text.length - 1)]!;
    const [state, before] = now.pop()!;
    if (cameFrom.has(state)) continue;
    cameFrom.set(state, before);
    const position = state % width;
    farthest = Math.max(farthest, position);
    const word = spoken[Math.floor(state / width)];
    if (!word) continue;
    const { letters, deleted } = word;
    const next = state + width;
    if (!letters || deleted) now.push([next, state]);
    else if (position === text.length) later.push([next, state]);
    if (letters && text.startsWith(letters, position) && runAt[position] === runAt[position + letters.length - 1]) {
      (deleted ? later : now).push([next + letters.length, state]);
    }
  }

  const positions: number[] = [];
  for (let state = goal; state >= 0; state = cameFrom.get(state)!) positions.push(state % width);
  positions.reverse();
  const isNamed = (index: number) => positions[index + 1]! > positions[index]!;
  const isCut = spoken.some(({ letters, deleted }, index) => letters && !deleted && !isNamed(index));
  // The punctuation that the other words of the text bring along, by its place in the text.
  const own = new Map<number, string>();
  const bring = (position: number, mark: string) => own.set(position, `${own.get(position) ?? ''} ${mark}`);
  spoken.forEach(({ text: raw, letters, deleted }, index) => {
    if (letters ? !isNamed(index) || runAt[positions[index]!]!.struck : deleted) return;
    const [first, ...others] = raw.toLowerCase().split(/[\p{L}\p{N}]+/u);
    bring(positions[index]!, first!);
    if (others.length) bring(positions[index + 1]!, others.at(-1)!);
  });
  return spoken.map(({ text: raw, letters, deleted }, index) => {
    const position = positions[index]!;
    if (letters) return isNamed(index) && !runAt[position]!.struck;
    const mark = raw.trim().toLowerCase();
    const named = (marks.get(position) ?? []).filter((part) => part.text.includes(mark));
    if (deleted) {
      // It is written back if the text has more of it than the other words bring along.
      const count = (part: string) => (mark ? part.split(mark).length - 1 : 0);
      const isRestored = named.reduce((sum, { text: part, struck }) => sum + (struck ? 0 : count(part)), 0) > count(own.get(position) ?? '');
      if (isRestored) bring(position, mark);
      return isRestored;
    }
    // Punctuation alone stays as it is, unless it is struck or the text ends before it.
    return named.length ? named.some(({ struck }) => !struck) : !isCut || position < text.length;
  });
}
