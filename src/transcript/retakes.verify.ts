import assert from 'node:assert/strict';
import { findRetakes } from './retakes.ts';

/** The earlier takes in a text, each with the words that both takes share. */
const takes = (text: string) => {
  const words = text.split(' ');
  return findRetakes(words).map(({ from, to, repeated }) => [words.slice(from, to).join(' '), words.slice(to, to + repeated).join(' ')]);
};

// A sentence that is broken off and started again, with other punctuation and with something said in between.
assert.deepEqual(takes('Today we look at the, sorry, today we look at the engine.'), [['Today we look at the, sorry,', 'today we look at the']]);
assert.deepEqual(takes('So the engine is, the engine is cold.'), [['the engine is,', 'the engine is']]);
// Three takes: the first two can go.
assert.deepEqual(takes('press the red press the red press the red button'), [['press the red', 'press the red'], ['press the red', 'press the red']]);
// Two words count only without anything in between. One word never does.
assert.deepEqual(takes('It is it is cold'), [['It is', 'it is']]);
assert.deepEqual(takes('It is cold and it is wet'), []);
assert.deepEqual(takes('very very good'), []);
// A phrase that comes back much later is no retake.
assert.deepEqual(takes(`press the button ${Array.from({ length: 13 }, (_, index) => `w${index}`).join(' ')} press the button`), []);
assert.equal(takes(`press the button ${Array.from({ length: 12 }, (_, index) => `w${index}`).join(' ')} press the button`).length, 1);
// Letters of every script count, and entries without any do not.
assert.deepEqual(takes('Сегодня мы едем — сегодня мы едем домой'), [['Сегодня мы едем —', 'сегодня мы едем']]);
assert.deepEqual(takes('... ... ... ...'), []);
assert.deepEqual(findRetakes([]), []);
console.log('retakes.verify: ok');
