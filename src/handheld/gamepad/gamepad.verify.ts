// Controller input rules: what counts as a press, when it repeats, which of two
// pads is listened to, and that nothing is polled once no pad is there.
import assert from 'node:assert/strict';
import { createInputDedupe } from './dedupe';
import { startGamepadLoop } from './gamepadLoop';
import { createPadPicker, type IndexedPad } from './padPicker';
import { INITIAL_PAD_STATE, releasePad, stepPad, type PadEvent, type PadState } from './stepPad';

const A = 0, B = 1, LT = 6, RT = 7, LEFT = 14;
interface Input { held?: number[]; triggers?: Record<number, number>; axes?: number[]; index?: number }
const pad = ({ held = [], triggers = {}, axes = [0, 0, 0, 0], index = 0 }: Input = {}): IndexedPad => ({
  index, connected: true, axes,
  buttons: Array.from({ length: 17 }, (_, i) => ({
    pressed: held.includes(i), value: triggers[i] ?? (held.includes(i) ? 1 : 0),
  })),
});

/** Feeds snapshots through stepPad and names what came out. */
function session(swapSticks = false) {
  let state: PadState = INITIAL_PAD_STATE;
  const name = (e: PadEvent): string => (e.kind === 'axis' ? `${e.axis}=${Number(e.value.toFixed(2))}`
    : e.kind === 'disconnect' ? 'disconnect' : `${e.kind} ${e.button}`);
  const take = (result: { state: PadState; events: PadEvent[] }): string[] => {
    state = result.state;
    return result.events.map(name);
  };
  return {
    step: (input: Input | null, now: number) => take(stepPad(state, input && pad(input), now, swapSticks)),
    release: () => take(releasePad(state)),
    state: () => state,
  };
}

// Dead zone and scaling
{
  const s = session();
  s.step({}, 0);
  assert.deepEqual(s.step({ axes: [0.17, 0, 0, 0.17] }, 16), [], 'a resting stick is silent');
  assert.deepEqual(s.step({ axes: [0.14, 0.14, 0, 0] }, 32), ['jog=0.02'], 'the dead zone is radial, not per axis');
  assert.deepEqual(s.step({ axes: [1, 0, -1, 0] }, 48), ['jog=1', 'zoom=-1'], 'full deflection reaches 1');
  assert.deepEqual(s.step({ axes: [1, 0, 0, 1] }, 64), ['jog=1', 'zoom=0', 'tracks=1'], 'a held axis keeps reporting; a centered one says 0');
  assert.deepEqual(s.step({}, 80), ['jog=0', 'tracks=0']);
  assert.deepEqual(s.step({}, 96), [], 'zero is reported once');
  assert.deepEqual(s.step({ triggers: { [RT]: 0.08 } }, 112), [], 'triggers have their own threshold');
  assert.deepEqual(s.step({ triggers: { [RT]: 1 } }, 128), ['shuttle=1']);
  assert.deepEqual(s.step({ triggers: { [LT]: 1 } }, 144), ['shuttle=-1']);
  const idle = session();
  idle.step({}, 0);
  const before = idle.state();
  assert.equal(stepPad(before, pad(), 16).state, before, 'an idle pad allocates no new state');
}
// Swapped sticks
{
  const s = session(true);
  s.step({}, 0);
  assert.deepEqual(s.step({ axes: [1, 0, -1, 0] }, 16), ['jog=-1', 'zoom=1'], 'left-handed: the right stick jogs');
}
// Press, repeat, release
{
  const s = session();
  s.step({}, 0);
  assert.deepEqual(s.step({ held: [LEFT] }, 100), ['press left']);
  assert.deepEqual(s.step({ held: [LEFT] }, 449), [], 'no repeat before 350 ms');
  assert.deepEqual(s.step({ held: [LEFT] }, 450), ['repeat left']);
  assert.deepEqual(s.step({ held: [LEFT] }, 509), []);
  assert.deepEqual(s.step({ held: [LEFT] }, 510), ['repeat left'], 'then every 60 ms');
  assert.deepEqual(s.step({ held: [LEFT] }, 900), ['repeat left'], 'a late frame gives one repeat, not a burst');
  assert.deepEqual(s.step({}, 910), ['release left']);
}
// Neutral before re-arming
{
  const s = session();
  assert.deepEqual(s.step({ held: [A], axes: [1, 0, 0, 0] }, 0), [], 'the press that reveals the pad does nothing');
  assert.deepEqual(s.step({ held: [A], axes: [1, 0, 0, 0] }, 1000), [], 'nor does holding it');
  assert.deepEqual(s.step({ held: [A, B], axes: [1, 0, 0, 0] }, 1016), ['press b'], 'a stuck control does not block the others');
  assert.deepEqual(s.step({}, 1032), ['release b']);
  assert.deepEqual(s.step({ held: [A], axes: [1, 0, 0, 0] }, 1048), ['press a', 'jog=1'], 'released once, it works again');
  assert.deepEqual(s.release(), ['release a', 'jog=0'], 'a pause lets go of everything');
  assert.deepEqual(s.step({ held: [A], axes: [1, 0, 0, 0] }, 1064), [], 'and what is still held stays silent');
}
// Disconnect
{
  const s = session();
  assert.deepEqual(s.step(null, 0), [], 'no pad, no disconnect');
  s.step({}, 16);
  s.step({ held: [A] }, 32);
  assert.deepEqual(s.step(null, 48), ['release a', 'disconnect']);
  assert.deepEqual(s.step(null, 64), [], 'reported once');
}
// Two pads
{
  const pick = createPadPicker();
  const at = (...pads: (IndexedPad | null)[]) => pick(pads)?.index ?? null;
  assert.equal(at(pad({ index: 0 }), pad({ index: 1 })), 0);
  assert.equal(at(pad({ index: 0, held: [A] }), pad({ index: 1, held: [A] })), 0, 'a mirrored press stays on the active pad');
  assert.equal(at(pad({ index: 0 }), pad({ index: 1, held: [A] })), 0, 'a copy released late is not a new press');
  assert.equal(at(pad({ index: 0 }), pad({ index: 1 })), 0);
  assert.equal(at(pad({ index: 0 }), pad({ index: 1, held: [A] })), 1, 'using the other pad switches to it');
  assert.equal(at(pad({ index: 0, held: [A] }), pad({ index: 1, held: [A] })), 1, 'its late copy does not switch back');
  assert.equal(at(pad({ index: 0 }), pad({ index: 1, axes: [0.3, 0, 0, 0] })), 1);
  assert.equal(at(pad({ index: 0, held: [B] }), pad({ index: 1, axes: [0.3, 0, 0, 0] })), 0, 'a drifting stick does not hold on to control');
  assert.equal(at(null, pad({ index: 1 })), null, 'losing the active pad is reported');
  assert.equal(at(null, pad({ index: 1 })), 1, 'before the next one takes over');
}
// One physical press, two reports
{
  const key = (name: string, isTrusted = true) => ({ key: name, isTrusted });
  const padFirst = createInputDedupe();
  assert.equal(padFirst.pad('a', 100), true);
  assert.equal(padFirst.key(key('Enter'), 130), false, 'the key echo of a button is dropped');
  assert.equal(padFirst.key(key('ArrowDown'), 130), true, 'an unrelated key is not');
  assert.equal(padFirst.key(key('Enter'), 181), true, 'after the window it is a press of its own');
  const keyFirst = createInputDedupe();
  assert.equal(keyFirst.key(key('ArrowLeft'), 100), true);
  assert.equal(keyFirst.pad('left', 140), false, 'the button echo of a key is dropped');
  assert.equal(keyFirst.pad('right', 140), true);
  const synthetic = createInputDedupe();
  synthetic.pad('b', 100);
  assert.equal(synthetic.key(key('Escape', false), 101), true, 'the Escape this app sends for B passes');
  assert.equal(synthetic.key(key('x'), 101), true, 'typing passes');
}

// The loop, on a hand-cranked window
class FakeWindow extends EventTarget {
  clock = 0;
  pads: (IndexedPad | null)[] = [];
  frames = new Map<number, (now: number) => void>();
  nextFrame = 1;
  focused = true;
  polls = 0;
  document = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => this.focused });
  navigator = { getGamepads: () => { this.polls += 1; return this.pads; } };
  performance = { now: () => this.clock };
  requestAnimationFrame(fn: (now: number) => void): number {
    this.frames.set(this.nextFrame, fn);
    return this.nextFrame++;
  }
  cancelAnimationFrame(id: number): void { this.frames.delete(id); }
  frame(ms = 16): void {
    this.clock += ms;
    const due = [...this.frames.values()];
    this.frames.clear();
    for (const fn of due) fn(this.clock);
  }
  key(name: string): Event {
    const event = Object.defineProperties(new Event('keydown', { cancelable: true }), {
      key: { value: name }, isTrusted: { value: true },
    });
    this.dispatchEvent(event);
    return event;
  }
}
function run(typing = false) {
  const win = new FakeWindow();
  const events: string[] = [];
  const steps: number[] = [];
  const stop = startGamepadLoop({
    onEvent: (e, elapsedMs) => {
      if (e.kind === 'axis') steps.push(elapsedMs);
      events.push(e.kind === 'axis' ? `${e.axis}=${e.value}` : e.kind === 'disconnect' ? e.kind : `${e.kind} ${e.button}`);
    },
    swapSticks: () => false,
    isTyping: () => typing,
  }, win as unknown as Window);
  const seen = (): string[] => events.splice(0);
  const connect = (): void => {
    win.pads = [pad()];
    win.dispatchEvent(new Event('gamepadconnected'));
    win.frame();
  };
  return { win, stop, seen, steps, connect };
}
{
  const { win, stop, seen, steps, connect } = run();
  assert.equal(win.frames.size, 0, 'nothing is polled without a pad');
  connect();
  assert.equal(win.frames.size, 1);
  win.pads = [pad({ held: [A] })];
  win.frame();
  assert.deepEqual(seen(), ['press a']);

  const polled = win.polls;
  win.frame(8);
  assert.equal(win.polls, polled, 'a 120 Hz screen does not poll twice as often');
  win.frame(8);
  assert.equal(win.polls, polled + 1);

  win.pads = [pad({ held: [A], axes: [1, 0, 0, 0] })];
  win.frame(16);
  win.frame(22);
  win.frame(500);
  assert.deepEqual(steps, [16, 22, 100], 'a held stick says how long it moved, and a stalled page is no jump');
  win.pads = [pad({ held: [A] })];
  win.frame();
  seen();

  win.pads = [];
  win.frame();
  assert.deepEqual(seen(), ['release a', 'disconnect']);
  assert.equal(win.frames.size, 0, 'polling stops with the last pad');

  connect();
  win.pads = [pad({ held: [A] })];
  win.frame();
  seen();
  win.focused = false;
  win.dispatchEvent(new Event('blur'));
  assert.deepEqual(seen(), ['release a'], 'losing the window lets go of the pad');
  assert.equal(win.frames.size, 0);
  win.focused = true;
  win.dispatchEvent(new Event('focus'));
  win.frame();
  win.frame();
  assert.deepEqual(seen(), [], 'a button held through it does not act on return');

  win.focused = false;
  win.dispatchEvent(new Event('blur'));
  win.dispatchEvent(new Event('gamepadconnected'));
  assert.equal(win.frames.size, 0, 'a pad connecting behind another window does not start input');
  win.pads = [];
  win.dispatchEvent(new Event('gamepaddisconnected'));
  win.focused = true;
  win.dispatchEvent(new Event('focus'));
  win.frame();
  assert.deepEqual(seen(), ['disconnect'], 'a pad lost while the window was away is reported on return');
  connect();

  win.pads = [pad()];
  win.frame();
  win.pads = [pad({ axes: [1, 0, 0, 0] })];
  win.frame();
  assert.deepEqual(seen(), ['jog=1']);
  win.frame(5000);
  assert.deepEqual(seen(), ['jog=0'], 'waking from sleep does not resume a held stick');
  win.pads = [];
  win.frame(5000);
  assert.deepEqual(seen(), ['disconnect'], 'and waking without the pad is a disconnect');
  connect();

  stop();
  assert.equal(win.frames.size, 0);
  win.dispatchEvent(new Event('gamepadconnected'));
  assert.equal(win.frames.size, 0, 'and nothing restarts it once the handheld view is gone');
}
{
  const { win, seen, connect } = run();
  connect();
  assert.equal(win.key('ArrowDown').defaultPrevented, false, 'a keyboard works next to a pad');
  win.pads = [pad({ held: [13] })];
  win.frame();
  assert.deepEqual(seen(), [], 'key first: the button is the echo');
  win.pads = [pad()];
  win.frame(200);
  assert.equal(win.key('ArrowDown').defaultPrevented, true, 'once keys are known to mirror the pad, the pad alone acts');
  win.pads = [pad({ held: [13] })];
  win.frame();
  assert.deepEqual(seen(), ['release down', 'press down']);
}
{
  const { win, connect } = run(true);
  connect();
  win.key('ArrowDown');
  win.pads = [pad({ held: [13] })];
  win.frame();
  win.pads = [pad()];
  win.frame(200);
  assert.equal(win.key('ArrowDown').defaultPrevented, false, 'keys typed into a field always reach it');
}

console.log('gamepad.verify: dead zones, repeats, re-arming, two pads, echoes and polling all hold');
