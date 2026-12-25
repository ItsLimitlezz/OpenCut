// Controller bindings: the defaults in PAD_ACTIONS, an optional left-handed
// preset, then the user's own changes, persisted to localStorage. Same shape as
// shortcuts/keymap.ts and free of React for the same reason.
import {
  PAD_ACTIONS, isPadAxis, isPadInput, type PadAction, type PadContext, type PadInput,
} from './padActions';
import type { PadEvent } from './stepPad';

const LS_KEY = 'cc.padmap.v1';

export type PadPreset = 'default' | 'left';
export interface PadMap {
  readonly swapSticks: boolean;
  readonly bindings: Readonly<Record<PadContext, Readonly<Partial<Record<PadInput, PadAction>>>>>;
}
interface StoredPadmap {
  preset: PadPreset;
  overrides: Record<string, PadInput>; // padActionKey → input
}

export const padActionKey = (action: Pick<PadAction, 'context' | 'action'>): string =>
  `${action.context}.${action.action}`;
const ACTION_BY_KEY = new Map(PAD_ACTIONS.map((action) => [padActionKey(action), action]));

/**
 * The pad mirrored: choosing and editing move to the D-pad under the left thumb,
 * focus moves to the face buttons, and the sticks trade places. Each control
 * keeps its position (A and ↓ are both the bottom one).
 */
const MIRROR: Readonly<Partial<Record<PadInput, PadInput>>> = {
  a: 'down', b: 'right', x: 'left', y: 'up',
  down: 'a', right: 'b', left: 'x', up: 'y',
  ls: 'rs', rs: 'ls',
};

const presetInput = (action: PadAction, preset: PadPreset): PadInput =>
  (preset === 'left' ? MIRROR[action.input] : undefined) ?? action.input;

/** Give `key` the control, handing its old one to whatever used the new one, so no action is ever left without a control. */
function assign(bindings: ReadonlyMap<string, PadInput>, key: string, input: PadInput): Map<string, PadInput> {
  const next = new Map(bindings);
  const context = ACTION_BY_KEY.get(key)!.context;
  for (const [other, used] of bindings) {
    if (other !== key && used === input && ACTION_BY_KEY.get(other)!.context === context) {
      next.set(other, bindings.get(key)!);
    }
  }
  return next.set(key, input);
}

const presetBindings = (preset: PadPreset): Map<string, PadInput> =>
  new Map(PAD_ACTIONS.map((action) => [padActionKey(action), presetInput(action, preset)]));

const canBind = (key: string, input: unknown): input is PadInput => {
  const action = ACTION_BY_KEY.get(key);
  return !!action && isPadInput(input) && isPadAxis(input) === isPadAxis(action.input);
};

function readLS(): StoredPadmap {
  const empty: StoredPadmap = { preset: 'default', overrides: {} };
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_KEY) : null;
    const stored = raw ? JSON.parse(raw) as Partial<StoredPadmap> | null : null;
    if (!stored || typeof stored !== 'object') return empty;
    const preset = stored.preset === 'left' ? 'left' : 'default';
    const valid = Object.entries(stored.overrides ?? {}).filter(([key, input]) => canBind(key, input));
    // Replay rather than trust: a hand-edited file could give two actions one control.
    let bindings = presetBindings(preset);
    for (const [key, input] of valid) bindings = assign(bindings, key, input);
    return { preset, overrides: overridesOf(bindings, preset) };
  } catch {
    return empty;
  }
}

function overridesOf(bindings: ReadonlyMap<string, PadInput>, preset: PadPreset): Record<string, PadInput> {
  const defaults = presetBindings(preset);
  return Object.fromEntries([...bindings].filter(([key, input]) => defaults.get(key) !== input));
}

let user = readLS();
let cache: PadMap | null = null;
const listeners = new Set<() => void>();

function update(next: StoredPadmap): void {
  user = next;
  cache = null;
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(next)); } catch { /* private mode / quota */ }
  for (const fn of listeners) fn();
}

const currentBindings = (): Map<string, PadInput> =>
  new Map([...presetBindings(user.preset), ...Object.entries(user.overrides)]);

export function subscribePadmap(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The bindings in force (memoized until one changes). */
export function effectivePadMap(): PadMap {
  if (!cache) {
    const bindings: Record<PadContext, Partial<Record<PadInput, PadAction>>> = { main: {}, sheet: {}, trim: {}, osk: {} };
    for (const [key, input] of currentBindings()) {
      const action = ACTION_BY_KEY.get(key)!;
      bindings[action.context][input] = action;
    }
    cache = { swapSticks: user.preset === 'left', bindings };
  }
  return cache;
}

export function padInputFor(context: PadContext, action: string): PadInput | null {
  const bindings = effectivePadMap().bindings[context];
  for (const input in bindings) {
    if (bindings[input as PadInput]!.action === action) return input as PadInput;
  }
  return null;
}

export const getPadPreset = (): PadPreset => user.preset;
/** Switching layouts starts from that layout: old changes were made against the other one. */
export function setPadPreset(preset: PadPreset): void {
  if (preset !== user.preset) update({ preset, overrides: {} });
}

export const isPadCustomized = (): boolean => Object.keys(user.overrides).length > 0;

/** Actions that would trade controls with `action` if it took `input`. */
export function findPadConflicts(action: PadAction, input: PadInput): PadAction[] {
  const taken = effectivePadMap().bindings[action.context][input];
  return taken && taken !== action ? [taken] : [];
}

export function setPadBinding(action: PadAction, input: PadInput): void {
  const key = padActionKey(action);
  if (!canBind(key, input)) return;
  const bindings = assign(currentBindings(), key, input);
  update({ preset: user.preset, overrides: overridesOf(bindings, user.preset) });
}

export function resetPadBindings(): void {
  if (isPadCustomized()) update({ preset: user.preset, overrides: {} });
}

/** What an event means here, or null when it means nothing. Axis values stay on the event. */
export function resolvePadAction(e: PadEvent, ctx: PadContext, map: PadMap): string | null {
  if (e.kind === 'disconnect' || e.kind === 'release') return null;
  const bound = map.bindings[ctx][e.kind === 'axis' ? e.axis : e.button];
  if (!bound || (e.kind === 'repeat' && !bound.repeat)) return null;
  return bound.action;
}
