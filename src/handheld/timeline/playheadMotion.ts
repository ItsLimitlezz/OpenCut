// One frame loop moves the playhead at a speed: the triggers and stick hold a constant speed, a
// flick starts fast and coasts to a stop. It runs only while something moves and never re-renders.

export interface PlayheadMotion {
  /** Move at `framesPerSecond`; 0 stops. `coast` lets the speed die away. */
  run(framesPerSecond: number, coast?: boolean): void;
  stop(): void;
  readonly moving: boolean;
}

interface PlayheadMotionDeps {
  getFrame(): number;
  getLastFrame(): number;
  seek(frame: number): void;
  requestFrame?(callback: (now: number) => void): number;
  cancelFrame?(handle: number): void;
}

/** Fraction of a flick's speed left after one second. */
const COAST_PER_SECOND = 0.03;
/** A coasting playhead slower than this no longer visibly moves. */
const COAST_MIN_FRAMES_PER_SECOND = 4;
/** A stalled tab must not turn into one huge jump. */
const MAX_STEP_SECONDS = 0.1;

export function createPlayheadMotion({
  getFrame, getLastFrame, seek,
  requestFrame = (callback) => requestAnimationFrame(callback),
  cancelFrame = (handle) => cancelAnimationFrame(handle),
}: PlayheadMotionDeps): PlayheadMotion {
  let handle = 0;
  let speed = 0;
  let coasting = false;
  let position = 0;
  let previous = 0;

  function stop() {
    if (handle) cancelFrame(handle);
    handle = 0;
    speed = 0;
  }

  function tick(now: number) {
    // The first callback only sets the clock: rAF time and event time differ.
    const seconds = previous ? Math.min(MAX_STEP_SECONDS, (now - previous) / 1000) : 0;
    previous = now;
    const last = Math.max(0, getLastFrame());
    const shown = Math.round(position);
    position = Math.max(0, Math.min(last, position + speed * seconds));
    const frame = Math.round(position);
    if (frame !== shown) seek(frame);
    if (coasting) speed *= COAST_PER_SECOND ** seconds;
    const atEnd = speed < 0 ? position <= 0 : position >= last;
    if (atEnd || (coasting && Math.abs(speed) < COAST_MIN_FRAMES_PER_SECOND)) {
      handle = 0;
      speed = 0;
      return;
    }
    handle = requestFrame(tick);
  }

  return {
    run(framesPerSecond, coast = false) {
      if (!framesPerSecond) { stop(); return; }
      speed = framesPerSecond;
      coasting = coast;
      if (handle) return;
      position = getFrame();
      previous = 0;
      handle = requestFrame(tick);
    },
    stop,
    get moving() { return handle !== 0; },
  };
}
