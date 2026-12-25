// Steam Input and vendor tools can send a keyboard key along with the pad
// button. One physical press must act once, whichever of the two arrives first.

/** Keys the common desktop layouts send for each control. */
const KEYS: Readonly<Record<string, readonly string[]>> = {
  a: ['Enter', ' '],
  b: ['Escape'],
  x: [' '],
  y: [' '],
  lb: ['Tab'],
  rb: ['Tab'],
  view: ['Tab', 'Escape'],
  menu: ['Tab', 'Escape', 'Enter'],
  up: ['ArrowUp'],
  down: ['ArrowDown'],
  left: ['ArrowLeft'],
  right: ['ArrowRight'],
  // A stick sent as arrow keys would step frames while it also jogs.
  jog: ['ArrowLeft', 'ArrowRight'],
  tracks: ['ArrowUp', 'ArrowDown'],
};
const PADS_BY_KEY = new Map<string, string[]>();
for (const [pad, keys] of Object.entries(KEYS)) {
  for (const key of keys) PADS_BY_KEY.set(key, [...(PADS_BY_KEY.get(key) ?? []), pad]);
}

export interface InputDedupe {
  /** A pad control acted at `now`. False: its keyboard twin already did. */
  pad(key: string, now: number): boolean;
  /** A keydown arrived at `now`. False: its pad twin already acted. */
  key(e: Pick<KeyboardEvent, 'key' | 'isTrusted'>, now: number): boolean;
}

export function createInputDedupe(windowMs = 80): InputDedupe {
  const padAt = new Map<string, number>();
  const keyAt = new Map<string, number>();
  const recent = (at: ReadonlyMap<string, number>, names: readonly string[] | undefined, now: number): boolean =>
    names?.some((name) => now - (at.get(name) ?? -Infinity) <= windowMs) ?? false;
  return {
    pad(key, now) {
      if (recent(keyAt, KEYS[key], now)) return false;
      if (KEYS[key]) padAt.set(key, now);
      return true;
    },
    key(e, now) {
      // Keys this app synthesizes are the pad acting, never an echo of it.
      if (!e.isTrusted || !PADS_BY_KEY.has(e.key)) return true;
      if (recent(padAt, PADS_BY_KEY.get(e.key), now)) return false;
      keyAt.set(e.key, now);
      return true;
    },
  };
}
