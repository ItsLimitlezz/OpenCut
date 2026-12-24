// Finger input on the edge handles: a tap opens the step-by-step trim, a drag trims directly.
import { useEffect, useMemo, useRef } from 'react';
import { createFrameCoalescer } from '../../components/timeline/frameCoalescer';
import type { EdgeHandleEvents } from './HandheldLane';
import { TOUCH_SLOP_PX } from './touchGestures';
import type { TrimEdge } from './trimSession';

export interface EdgeHandleActions {
  enter(itemId: string, edge: TrimEdge): void;
  dragStart(itemId: string, edge: TrimEdge): void;
  dragBy(dx: number): void;
  dragEnd(): void;
  dragCancel(): void;
}

export function useEdgeHandles(actions: EdgeHandleActions): EdgeHandleEvents {
  // Lanes are memoized on these events, so they stay stable and read the newest actions.
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const events = useMemo(() => {
    let finger: { id: number; handle: HTMLElement; startX: number; moved: boolean } | null = null;
    const frames = createFrameCoalescer<number>(
      (callback) => requestAnimationFrame(callback),
      (handle) => cancelAnimationFrame(handle),
    );
    const handlers: EdgeHandleEvents = {
      onEnter: (itemId, edge) => actionsRef.current.enter(itemId, edge),
      onPointerDown(event) {
        event.stopPropagation();
        // A handle that left the page under a finger (its clip was deleted) never reports the release.
        if (event.button !== 0 || finger?.handle.isConnected) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        finger = { id: event.pointerId, handle: event.currentTarget, startX: event.clientX, moved: false };
      },
      onPointerMove(event) {
        if (finger?.id !== event.pointerId) return;
        event.stopPropagation();
        if (!finger.moved) {
          if (Math.abs(event.clientX - finger.startX) < TOUCH_SLOP_PX) return;
          finger.moved = true;
          finger.startX = event.clientX;
          const { itemId, edge } = event.currentTarget.dataset as { itemId: string; edge: TrimEdge };
          actionsRef.current.dragStart(itemId, edge);
          return;
        }
        frames.schedule(event.clientX - finger.startX, (dx) => actionsRef.current.dragBy(dx));
      },
      onPointerUp(event) {
        if (finger?.id !== event.pointerId) return;
        event.stopPropagation();
        const { moved, startX } = finger;
        finger = null;
        frames.cancel();
        if (!moved) {
          const { itemId, edge } = event.currentTarget.dataset as { itemId: string; edge: TrimEdge };
          actionsRef.current.enter(itemId, edge);
          return;
        }
        actionsRef.current.dragBy(event.clientX - startX);
        actionsRef.current.dragEnd();
      },
      onPointerCancel() {
        frames.cancel();
        if (finger?.moved) actionsRef.current.dragCancel();
        finger = null;
      },
    };
    return { handlers, dispose: () => { frames.cancel(); } };
  }, []);
  useEffect(() => events.dispose, [events]);
  return events.handlers;
}
