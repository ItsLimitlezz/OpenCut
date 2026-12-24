// Controller events reach whatever is on screen: the input package handles
// focus, overlays and typing; what is left goes to the open editor, if any.
import { padContext, runPadAction } from './focus/runPadAction';
import type { PadContext } from './gamepad/padActions';
import { effectivePadMap, resolvePadAction } from './gamepad/padmap';
import type { PadEvent } from './gamepad/stepPad';

export interface PadTarget {
  context(): PadContext;
  /** `elapsedMs` is the time a stick or trigger has been held since it last reported. */
  run(action: string, value: number, elapsedMs: number): void;
  /** The playhead must stop moving: a stick or trigger was let go, wherever that was reported. */
  rest(): void;
  disconnect(): void;
}

let target: PadTarget | null = null;

export function setPadTarget(next: PadTarget): () => void {
  target = next;
  return () => { if (target === next) target = null; };
}

export function routePadEvent(event: PadEvent, elapsedMs: number): void {
  if (event.kind === 'disconnect') {
    target?.rest();
    target?.disconnect();
    return;
  }
  // The context may have changed while the control was held, so letting go is
  // never looked up in the bindings: the playhead would keep running.
  if (event.kind === 'axis' && event.value === 0 && (event.axis === 'jog' || event.axis === 'shuttle')) {
    target?.rest();
    return;
  }
  const context = padContext(target?.context() ?? 'main');
  const action = resolvePadAction(event, context, effectivePadMap());
  if (!action) return;
  // In the main view the menu is the selected clip's. Offered to the focused
  // control first, the press would end there: nothing in that view has a menu.
  const ownMenu = target && context === 'main' && action === 'context-menu';
  if (!ownMenu && runPadAction(action, event, elapsedMs)) return;
  if (target) target.run(action, event.kind === 'axis' ? event.value : 1, elapsedMs);
  // The project list has no panel to close, but a name or a deletion to take back.
  else if (action === 'back') document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
}
