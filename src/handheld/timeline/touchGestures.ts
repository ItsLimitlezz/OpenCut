// Turns raw pointers into the three timeline gestures: one finger scrubs, two fingers pinch or
// pan the tracks. Kept free of the DOM so the rules can be tested without a browser.

export interface TimelineGestureHandlers {
  /**
   * The finger is no longer tapping what it touched. The caller captures the pointer, because the
   * clip under it can leave the DOM while the content moves and would take the events with it.
   */
  capture(pointerId: number): void;
  onScrubStart(): void;
  /** Horizontal distance from where the scrub started, in pixels. */
  onScrub(dx: number): void;
  /** Horizontal speed at release, in pixels per second. */
  onScrubEnd(velocity: number): void;
  onPinch(factor: number): void;
  onTrackPan(dy: number): void;
}

/** Movement below this stays a tap, so an unsteady thumb can still select a clip. */
export const TOUCH_SLOP_PX = 8;
/** A single finger moving this far next to a resting one is a gesture of its own. */
const ONE_FINGER_SLOP_PX = 3 * TOUCH_SLOP_PX;
/** Fingers closer than this give unusable distance ratios. */
const MIN_PINCH_PX = 24;
/** A finger that rested this long before lifting was placing the playhead, not flicking it. */
const FLICK_MAX_REST_MS = 60;

interface Pointer { id: number; x: number; y: number; moved: boolean }

export interface TimelineGestures {
  down(id: number, x: number, y: number, time: number): void;
  move(id: number, x: number, y: number, time: number): void;
  up(id: number, time: number): void;
  cancel(): void;
}

export function createTimelineGestures(handlers: TimelineGestureHandlers): TimelineGestures {
  const pointers: Pointer[] = [];
  let mode: 'idle' | 'tap' | 'scrub' | 'two' | 'pinch' | 'pan' | 'done' = 'idle';
  let startX = 0;
  let startY = 0;
  let velocity = 0;
  let lastTime = 0;
  let distance = 0;
  let middleY = 0;

  const spread = () => Math.max(
    MIN_PINCH_PX,
    Math.hypot(pointers[0]!.x - pointers[1]!.x, pointers[0]!.y - pointers[1]!.y),
  );
  const middle = () => (pointers[0]!.y + pointers[1]!.y) / 2;

  function moveTwo() {
    const nextDistance = spread();
    const nextMiddle = middle();
    if (mode === 'two') {
      // Decide once per gesture, so a pan does not also zoom by a few percent.
      const pinched = Math.abs(nextDistance - distance);
      const panned = Math.abs(nextMiddle - middleY);
      // Fingers report one after the other: judged after the first, a pan looks like a pinch.
      const slop = pointers.every((pointer) => pointer.moved) ? TOUCH_SLOP_PX : ONE_FINGER_SLOP_PX;
      if (Math.max(pinched, panned) < slop) return;
      mode = pinched >= panned ? 'pinch' : 'pan';
    }
    if (mode === 'pinch') handlers.onPinch(nextDistance / distance);
    else handlers.onTrackPan(nextMiddle - middleY);
    distance = nextDistance;
    middleY = nextMiddle;
  }

  return {
    down(id, x, y, time) {
      if (pointers.length >= 2) return;
      pointers.push({ id, x, y, moved: false });
      if (pointers.length === 1) {
        mode = 'tap';
        startX = x;
        startY = y;
        velocity = 0;
        lastTime = time;
        return;
      }
      if (mode === 'scrub') handlers.onScrubEnd(0);
      mode = 'two';
      for (const pointer of pointers) {
        pointer.moved = false;
        handlers.capture(pointer.id);
      }
      distance = spread();
      middleY = middle();
    },
    move(id, x, y, time) {
      const pointer = pointers.find((candidate) => candidate.id === id);
      if (!pointer) return;
      const dx = x - pointer.x;
      pointer.x = x;
      pointer.y = y;
      pointer.moved = true;
      if (mode === 'two' || mode === 'pinch' || mode === 'pan') { moveTwo(); return; }
      if (mode === 'tap') {
        if (Math.hypot(x - startX, y - startY) < TOUCH_SLOP_PX) return;
        mode = 'scrub';
        // Start from here, not from the touch point, so the content does not jump by the slop.
        startX = x;
        lastTime = time;
        handlers.capture(id);
        handlers.onScrubStart();
        return;
      }
      if (mode !== 'scrub') return;
      const elapsed = Math.max(1, time - lastTime);
      lastTime = time;
      velocity = velocity * 0.6 + (dx / elapsed) * 1000 * 0.4;
      handlers.onScrub(x - startX);
    },
    up(id, time) {
      const index = pointers.findIndex((candidate) => candidate.id === id);
      if (index < 0) return;
      pointers.splice(index, 1);
      if (mode === 'scrub') handlers.onScrubEnd(time - lastTime > FLICK_MAX_REST_MS ? 0 : velocity);
      // After two fingers, the one still down must not start scrubbing from a random place.
      mode = pointers.length ? 'done' : 'idle';
    },
    cancel() {
      if (mode === 'scrub') handlers.onScrubEnd(0);
      pointers.length = 0;
      mode = 'idle';
    },
  };
}
