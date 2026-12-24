// Controller events reach whatever is on screen: the input package handles
// focus, overlays and typing; what is left goes to the open editor, if any.
import {
  effectivePadMap, padContext, resolvePadAction, runPadAction, type PadContext, type PadEvent,
} from './deps';

export interface PadTarget {
  context(): PadContext;
  run(action: string, value: number): void;
  /** The playhead must stop moving: a stick or trigger was let go, wherever that was reported. */
  rest(): void;
  disconnect(): void;
}

let target: PadTarget | null = null;

export function setPadTarget(next: PadTarget): () => void {
  target = next;
  return () => { if (target === next) target = null; };
}

export function routePadEvent(event: PadEvent): void {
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
  const action = resolvePadAction(event, padContext(target?.context() ?? 'main'), effectivePadMap());
  if (!action || runPadAction(action, event)) return;
  target?.run(action, event.kind === 'axis' ? event.value : 1);
}
