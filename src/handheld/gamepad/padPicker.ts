import { padBusy, padButtonDown, type PadSnapshot } from './stepPad';

export interface IndexedPad extends PadSnapshot {
  readonly index: number;
  readonly connected: boolean;
}

/**
 * Follows the most recently used pad. Steam can expose the real pad and a
 * virtual copy that press together, so a second pad only takes over while the
 * current one is idle: the copy of a press in progress never counts as a switch.
 */
export function createPadPicker(): (pads: readonly (IndexedPad | null)[]) => IndexedPad | null {
  let active: number | null = null;
  const wasBusy: boolean[] = [];
  return (pads) => {
    let current: IndexedPad | null = null;
    let first: IndexedPad | null = null;
    let fresh: IndexedPad | null = null;
    for (const pad of pads) {
      if (!pad?.connected) continue;
      first ??= pad;
      if (pad.index === active) current = pad;
      const busy = padBusy(pad);
      if (busy && !wasBusy[pad.index]) fresh = pad;
      wasBusy[pad.index] = busy;
    }
    if (active === null) {
      active = first?.index ?? null;
      return first;
    }
    if (!current) {
      // Report the loss first; the next poll adopts whatever pad is left.
      active = null;
      return null;
    }
    // A button outranks a resting thumb or a drifting stick on the current pad.
    if (fresh && fresh !== current && !padButtonDown(current)
      && (!padBusy(current) || padButtonDown(fresh))) {
      active = fresh.index;
      return fresh;
    }
    return current;
  };
}
