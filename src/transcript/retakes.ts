// Finds where a speaker starts a sentence again. It only points at them: a repetition can be
// meant, so whoever edits decides which take goes.

/** Repeated words that make a retake. Two are enough if nothing is said between the takes. */
const MIN_WORDS = 3;
const MIN_WORDS_IN_A_ROW = 2;
/** Most words between the end of the repeated phrase and its second start. */
const MAX_WORDS_BETWEEN = 12;
const MAX_PHRASE_WORDS = 60;

export interface Retake {
  /** Position of the first word of the earlier take. */
  readonly from: number;
  /** Position at which the later take begins, so [from, to) is what the later take replaces. */
  readonly to: number;
  /** How many words both takes have in common. */
  readonly repeated: number;
}

const spoken = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Retakes in what is said, in order. Three takes of one sentence give two of them. */
export function findRetakes(texts: readonly string[]): Retake[] {
  const words = texts.map((text, position) => ({ text: spoken(text), position })).filter(({ text }) => text);
  const retakes: Retake[] = [];
  let first = 0;
  while (first < words.length) {
    const end = Math.min(words.length, first + MAX_PHRASE_WORDS + MAX_WORDS_BETWEEN + 1);
    let next = first + 1;
    for (let second = first + 1; second < end; second += 1) {
      let repeated = 0;
      while (repeated < Math.min(MAX_PHRASE_WORDS, second - first)
        && words[first + repeated]!.text === words[second + repeated]?.text) repeated += 1;
      const between = second - first - repeated;
      if (repeated < (between ? MIN_WORDS : MIN_WORDS_IN_A_ROW) || between > MAX_WORDS_BETWEEN) continue;
      retakes.push({ from: words[first]!.position, to: words[second]!.position, repeated });
      next = second;
      break;
    }
    first = next;
  }
  return retakes;
}
