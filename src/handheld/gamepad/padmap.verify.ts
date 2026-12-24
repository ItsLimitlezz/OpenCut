import assert from 'node:assert/strict';

const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) },
});
// Two actions on X, an unknown action, an unknown button, and an axis for a button.
stored.set('cc.padmap.v1', JSON.stringify({
  preset: 'default',
  overrides: { 'main.split': 'x', 'main.accept': 'x', 'main.nope': 'a', 'main.back': 'zz', 'main.play-pause': 'jog' },
}));
const { PAD_ACTIONS, padInputLabel } = await import('./padActions');
const map = await import('./padmap');
type Input = import('./padActions').PadInput;

const action = (context: string, name: string) => PAD_ACTIONS.find((a) => a.context === context && a.action === name)!;
const press = (button: Input, ctx: 'main' | 'sheet' | 'trim' | 'osk' = 'main') =>
  map.resolvePadAction({ kind: 'press', button: button as 'a' }, ctx, map.effectivePadMap());
/** Every action keeps a control of its own in its context. */
const assertComplete = (when: string): void => {
  for (const a of PAD_ACTIONS) {
    const input = map.padInputFor(a.context, a.action);
    assert.ok(input, `${when}: ${a.context}.${a.action} has a control`);
    assert.equal(map.effectivePadMap().bindings[a.context][input], a);
  }
};

assertComplete('damaged settings');
assert.equal(press('x'), 'accept', 'the valid part of saved settings is kept');
assert.equal(press('b'), 'back');

map.resetPadBindings();
assert.equal(map.isPadCustomized(), false);
assert.deepEqual([press('a'), press('b'), press('x'), press('y'), press('view'), press('menu')],
  ['accept', 'back', 'play-pause', 'split', 'quick-menu', 'all-actions']);
assert.deepEqual([press('a', 'trim'), press('b', 'trim'), press('lb', 'trim'), press('rb', 'trim')],
  ['trim-commit', 'trim-cancel', 'trim-back', 'trim-fwd']);
assert.equal(press('y', 'sheet'), null, 'Y does not split the timeline from inside a sheet');
const m = map.effectivePadMap();
assert.equal(map.effectivePadMap(), m, 'the map is not rebuilt per event');
assert.equal(map.resolvePadAction({ kind: 'repeat', button: 'lb' }, 'main', m), 'seek-back', 'frame steps repeat');
assert.equal(map.resolvePadAction({ kind: 'repeat', button: 'a' }, 'main', m), null, 'holding A accepts once');
assert.equal(map.resolvePadAction({ kind: 'release', button: 'a' }, 'main', m), null);
assert.equal(map.resolvePadAction({ kind: 'axis', axis: 'jog', value: 0 }, 'main', m), 'jog', 'the final 0 arrives too');
assert.equal(map.resolvePadAction({ kind: 'disconnect' }, 'main', m), null);

// Remapping trades controls instead of losing one.
let notified = 0;
const unsubscribe = map.subscribePadmap(() => { notified += 1; });
assert.deepEqual(map.findPadConflicts(action('main', 'split'), 'a'), [action('main', 'accept')]);
assert.deepEqual(map.findPadConflicts(action('main', 'split'), 'y'), []);
map.setPadBinding(action('main', 'split'), 'a');
assert.deepEqual([press('a'), press('y'), press('a', 'sheet')], ['split', 'accept', 'accept'], 'only its own context changes');
assert.equal(notified, 1);
map.setPadBinding(action('main', 'split'), 'jog');
assert.equal(press('a'), 'split', 'a stick cannot stand in for a button');
map.setPadBinding(action('main', 'split'), 'ls');
assert.equal(press('ls'), 'split', 'a free button needs no trade');
assert.equal(press('a'), null);
assertComplete('after remapping');
assert.deepEqual(JSON.parse(stored.get('cc.padmap.v1')!), { preset: 'default', overrides: { 'main.split': 'ls', 'main.accept': 'y' } });

map.setPadPreset('left');
assertComplete('left-handed');
assert.deepEqual([press('down'), press('right'), press('left'), press('up')], ['accept', 'back', 'play-pause', 'split']);
assert.deepEqual([press('a'), press('b'), press('x'), press('y')], ['focus-down', 'focus-right', 'focus-left', 'focus-up']);
assert.equal(map.effectivePadMap().swapSticks, true);
assert.equal(padInputLabel('jog', true), 'RS ↔');
map.setPadPreset('default');
assert.equal(press('a'), 'accept');
unsubscribe();

console.log('padmap.verify: every action keeps a control through damaged settings, remapping and the left-handed layout');
