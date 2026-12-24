import { useEffect, useRef } from 'react';
import { t } from '../../i18n/locale';
import { showAppToast } from '../../ui/appToast';
import { isTextField } from '../focus/fields';
import { keepFocus } from '../focus/scopes';
import { isOskOpen } from '../osk/oskStore';
import { startGamepadLoop } from './gamepadLoop';
import { effectivePadMap } from './padmap';
import type { PadButton, PadEvent } from './stepPad';

let capture: ((button: PadButton) => void) | null = null;

/** Hand the next button press to the remapping list instead of the editor. Returns a cancel. */
export function captureNextButton(onButton: (button: PadButton) => void): () => void {
  capture = onButton;
  return () => { if (capture === onButton) capture = null; };
}

/**
 * Controller input for the handheld shell; mount it once. Events never set React
 * state here, so an analog stick costs no render. Losing the pad reports it to
 * the user and as `disconnect`; pausing playback is up to the caller.
 */
export function useGamepad(onEvent: (e: PadEvent, elapsedMs: number) => void): void {
  const handler = useRef(onEvent);
  useEffect(() => { handler.current = onEvent; });
  useEffect(() => startGamepadLoop({
    onEvent: (event, elapsedMs) => {
      if (capture && event.kind === 'press') {
        const take = capture;
        capture = null;
        take(event.button);
        return;
      }
      if (event.kind === 'disconnect') showAppToast(t('手柄已断开'), { error: true });
      handler.current(event, elapsedMs);
    },
    onPoll: keepFocus,
    swapSticks: () => effectivePadMap().swapSticks,
    isTyping: (target) => isTextField(target) && !isOskOpen(),
  }), []);
}
