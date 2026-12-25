// The one place that polls the Gamepad API. It runs only while a pad is
// connected and the page has focus; with no pad there is no timer at all.
import { createInputDedupe } from './dedupe';
import { createPadPicker } from './padPicker';
import { INITIAL_PAD_STATE, releasePad, stepPad, type PadEvent } from './stepPad';

/** Faster screens (120 Hz) skip polls: a stick needs no more reports than this. */
const MIN_POLL_MS = 12;
/** A stalled page must not turn a held stick into one huge jump. */
const MAX_STEP_MS = 100;
/** A longer gap means the device slept or the page was frozen. */
const SLEEP_GAP_MS = 1000;
const MIRRORED_KEYS = new Set(['Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export interface GamepadLoopOptions {
  /** `elapsedMs`: time since the last poll, so a held stick moves things at the same speed on every screen. */
  onEvent: (e: PadEvent, elapsedMs: number) => void;
  /** After every poll, with or without events. */
  onPoll?: (now: number) => void;
  swapSticks: () => boolean;
  /** True while a physical key belongs to a text field rather than to navigation. */
  isTyping: (target: EventTarget | null) => boolean;
}

export function startGamepadLoop(options: GamepadLoopOptions, win: Window = window): () => void {
  const pick = createPadPicker();
  const dedupe = createInputDedupe();
  let state = INITIAL_PAD_STATE;
  let frame: number | null = null;
  let polledAt = -Infinity;
  // Once a key was seen shadowing a button, the pad alone speaks for it. A key
  // that wins the race would otherwise act differently from its button.
  let keysMirrorPad = false;

  const deliver = (events: readonly PadEvent[], now: number, elapsedMs = 0): void => {
    for (const event of events) {
      const control = event.kind === 'axis' && event.value ? event.axis
        : event.kind === 'press' || event.kind === 'repeat' ? event.button : null;
      if (control && !dedupe.pad(control, now)) {
        keysMirrorPad = true;
        continue;
      }
      options.onEvent(event, elapsedMs);
    }
  };
  const release = (): void => {
    const next = releasePad(state);
    state = next.state;
    deliver(next.events, win.performance.now());
  };
  const poll = (now: number): void => {
    frame = null;
    if (now - polledAt < MIN_POLL_MS) {
      frame = win.requestAnimationFrame(poll);
      return;
    }
    if (now - polledAt > SLEEP_GAP_MS) release();
    const elapsed = Math.min(MAX_STEP_MS, now - polledAt);
    polledAt = now;
    const pads = win.navigator.getGamepads();
    const pad = pick(pads);
    const next = stepPad(state, pad, now, options.swapSticks());
    state = next.state;
    if (pad || pads.some((other) => other?.connected)) frame = win.requestAnimationFrame(poll);
    deliver(next.events, now, elapsed);
    options.onPoll?.(now);
  };
  const start = (): void => {
    // A pad (re)connecting must not drive the editor from behind another window, such as a game.
    if (frame === null && !win.document.hidden && win.document.hasFocus()) frame = win.requestAnimationFrame(poll);
  };
  const pause = (): void => {
    if (frame !== null) win.cancelAnimationFrame(frame);
    frame = null;
    release();
  };
  const onBlur = (): void => {
    // Focus moving into an iframe also blurs the window; the page is still in use.
    if (!win.document.hasFocus()) pause();
  };
  const onVisibility = (): void => (win.document.hidden ? pause() : start());
  const onKeyDown = (event: KeyboardEvent): void => {
    const mirrored = event.isTrusted && keysMirrorPad && frame !== null
      && MIRRORED_KEYS.has(event.key) && !options.isTyping(event.target);
    if (!mirrored && dedupe.key(event, win.performance.now())) return;
    keysMirrorPad = true;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  win.addEventListener('gamepadconnected', start);
  win.addEventListener('gamepaddisconnected', start);
  win.addEventListener('focus', start);
  win.addEventListener('blur', onBlur);
  win.document.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('keydown', onKeyDown, true);
  if (win.navigator.getGamepads().some((pad) => pad?.connected)) start();

  return () => {
    pause();
    win.removeEventListener('gamepadconnected', start);
    win.removeEventListener('gamepaddisconnected', start);
    win.removeEventListener('focus', start);
    win.removeEventListener('blur', onBlur);
    win.document.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('keydown', onKeyDown, true);
  };
}
