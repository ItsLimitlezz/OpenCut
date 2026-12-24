// Turns raw pad snapshots into edges, repeats and analog values. Pure: the
// caller owns the clock and the polling, so every timing rule is testable.

/** W3C "standard" mapping order. LT/RT (6, 7) are analog and drive `shuttle`. */
const BUTTONS = [
  'a', 'b', 'x', 'y', 'lb', 'rb', null, null,
  'view', 'menu', 'ls', 'rs', 'up', 'down', 'left', 'right',
] as const;
export type PadButton = NonNullable<(typeof BUTTONS)[number]>;
export type PadAxis = 'jog' | 'zoom' | 'tracks' | 'shuttle';
/**
 * Axis values are -1..1 and arrive on every poll (about 16 ms apart) while the
 * control is deflected, then once as 0. Positive is right, down, or RT.
 */
export type PadEvent =
  | { kind: 'press' | 'repeat' | 'release'; button: PadButton }
  | { kind: 'axis'; axis: PadAxis; value: number }
  | { kind: 'disconnect' };

/** The part of the browser's Gamepad this module reads. */
export interface PadSnapshot {
  readonly buttons: readonly { readonly pressed: boolean; readonly value: number }[];
  readonly axes: readonly number[];
}

export interface PadState {
  readonly connected: boolean;
  /** Per button: UP, BLOCKED, or the time its next repeat is due. */
  readonly buttons: readonly number[];
  /** Last value per axis; NaN while blocked. */
  readonly axes: readonly number[];
}

export const DEAD_ZONE = 0.18;
export const TRIGGER_THRESHOLD = 0.08;
export const REPEAT_DELAY_MS = 350;
export const REPEAT_MS = 60;

const UP = -1;
// Not seen released since input was paused (first contact, blur, reconnect): stays
// silent until it is, so a button held through a pause never acts on its own.
const BLOCKED = -2;
const AXES: readonly PadAxis[] = ['jog', 'zoom', 'tracks', 'shuttle'];
const NO_EVENTS: PadEvent[] = [];

export const INITIAL_PAD_STATE: PadState = {
  connected: false,
  buttons: BUTTONS.map(() => BLOCKED),
  axes: AXES.map(() => Number.NaN),
};
/** Still connected, so losing the pad during the pause is reported afterwards. */
const PAUSED_PAD_STATE: PadState = { ...INITIAL_PAD_STATE, connected: true };

/** Radial, so a diagonal push is not eaten twice; rescaled to start at 0. */
function stick(pad: PadSnapshot, index: number, component: 0 | 1): number {
  const x = pad.axes[index] ?? 0;
  const y = pad.axes[index + 1] ?? 0;
  const magnitude = Math.hypot(x, y);
  if (magnitude <= DEAD_ZONE) return 0;
  const scaled = (Math.min(1, magnitude) - DEAD_ZONE) / (1 - DEAD_ZONE);
  return ((component === 0 ? x : y) / magnitude) * scaled;
}

function trigger(pad: PadSnapshot, index: number): number {
  const value = pad.buttons[index]?.value ?? 0;
  return value <= TRIGGER_THRESHOLD ? 0 : (value - TRIGGER_THRESHOLD) / (1 - TRIGGER_THRESHOLD);
}

function axisValue(pad: PadSnapshot, axis: PadAxis, swapSticks: boolean): number {
  const main = swapSticks ? 2 : 0;
  const second = swapSticks ? 0 : 2;
  switch (axis) {
    case 'jog': return stick(pad, main, 0);
    case 'zoom': return stick(pad, second, 0);
    case 'tracks': return stick(pad, second, 1);
    case 'shuttle': return trigger(pad, 7) - trigger(pad, 6);
  }
}

/** Is anything on this pad pressed or deflected? */
export function padBusy(pad: PadSnapshot): boolean {
  return padButtonDown(pad)
    || Math.hypot(pad.axes[0] ?? 0, pad.axes[1] ?? 0) > DEAD_ZONE
    || Math.hypot(pad.axes[2] ?? 0, pad.axes[3] ?? 0) > DEAD_ZONE;
}

export function padButtonDown(pad: PadSnapshot): boolean {
  for (let i = 0; i < BUTTONS.length; i += 1) if (pad.buttons[i]?.pressed) return true;
  return trigger(pad, 6) > 0 || trigger(pad, 7) > 0;
}

/** Let go of everything (blur, hidden page, sleep). What is still held must be released before it acts again. */
export function releasePad(s: PadState): { state: PadState; events: PadEvent[] } {
  if (!s.connected) return { state: s, events: NO_EVENTS };
  const events: PadEvent[] = [];
  s.buttons.forEach((due, i) => {
    if (due >= 0) events.push({ kind: 'release', button: BUTTONS[i]! });
  });
  s.axes.forEach((value, i) => {
    if (value) events.push({ kind: 'axis', axis: AXES[i]!, value: 0 });
  });
  return { state: PAUSED_PAD_STATE, events };
}

export function stepPad(
  s: PadState,
  pad: PadSnapshot | null,
  now: number,
  swapSticks = false,
): { state: PadState; events: PadEvent[] } {
  if (!pad) {
    return s.connected
      ? { state: INITIAL_PAD_STATE, events: [...releasePad(s).events, { kind: 'disconnect' }] }
      : { state: s, events: NO_EVENTS };
  }
  // An idle pad keeps the same state and the shared empty list: nothing is copied.
  let events = NO_EVENTS;
  let buttons = s.buttons as number[];
  let axes = s.axes as number[];
  const emit = (event: PadEvent): void => {
    if (events === NO_EVENTS) events = [];
    events.push(event);
  };
  const setButton = (i: number, due: number): void => {
    if (buttons === s.buttons) buttons = [...buttons];
    buttons[i] = due;
  };
  const setAxis = (i: number, value: number): void => {
    if (axes === s.axes) axes = [...axes];
    axes[i] = value;
  };

  for (let i = 0; i < BUTTONS.length; i += 1) {
    const button = BUTTONS[i];
    if (!button) continue;
    const down = pad.buttons[i]?.pressed ?? false;
    const due = s.buttons[i]!;
    if (!down) {
      if (due >= 0) emit({ kind: 'release', button });
      if (due !== UP) setButton(i, UP);
    } else if (due === UP) {
      emit({ kind: 'press', button });
      setButton(i, now + REPEAT_DELAY_MS);
    } else if (due >= 0 && now >= due) {
      emit({ kind: 'repeat', button });
      // A late frame gives one repeat, never a burst to catch up.
      setButton(i, Math.max(due + REPEAT_MS, now));
    }
  }
  for (let i = 0; i < AXES.length; i += 1) {
    const value = axisValue(pad, AXES[i]!, swapSticks);
    const last = s.axes[i]!;
    if (Number.isNaN(last)) {
      if (!value) setAxis(i, 0);
      continue;
    }
    if (value || last) emit({ kind: 'axis', axis: AXES[i]!, value });
    if (value !== last) setAxis(i, value);
  }
  const unchanged = s.connected && buttons === s.buttons && axes === s.axes;
  return { state: unchanged ? s : { connected: true, buttons, axes }, events };
}
