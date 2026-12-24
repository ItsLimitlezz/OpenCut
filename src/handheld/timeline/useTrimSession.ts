// Holds the trim in progress for both ways of trimming: step by step (A enters, bumpers nudge,
// A commits, B cancels) and dragging an edge handle with a finger.
import { useCallback, useEffect, useRef, useState } from 'react';
import { commitTimelineDragGesture } from '../../components/timeline/timelineDragCommit';
import { SNAP_PX, type Drag } from '../../components/timeline/timelineUtil';
import {
  collectTimelineSnapPoints, snapDraggedEdges, sortTimelineSnapPoints, type SnapHold, type SnapPoint,
} from '../../editor/snap';
import type { EditorCommands } from '../../editor/store';
import type { TimelineState } from '../../editor/types';
import { beginTrim, nudgeTrim, trimStillApplies, type TrimEdge } from './trimSession';

interface FingerDrag {
  /** The session was already open, so letting go must not commit it. */
  keepOpen: boolean;
  startDelta: number;
  points: SnapPoint[];
  hold: SnapHold | null;
}

export function useTrimSession({ state, commands, ripple, snapping, onTrimChange }: {
  state: TimelineState;
  commands: EditorCommands;
  ripple: boolean;
  snapping: boolean;
  onTrimChange: (drag: Drag | null) => void;
}) {
  const [drag, setDrag] = useState<Drag | null>(null);
  // Two bumper presses can arrive before React renders; the ref is what they build on.
  const dragRef = useRef<Drag | null>(null);
  const fingerRef = useRef<FingerDrag | null>(null);
  const onTrimChangeRef = useRef(onTrimChange);
  onTrimChangeRef.current = onTrimChange;

  const update = useCallback((next: Drag | null) => {
    const current = dragRef.current;
    if (next === current || (next && current && next.deltaF === current.deltaF
      && next.snapAt === current.snapAt && next.mode === current.mode && next.id === current.id)) return;
    dragRef.current = next;
    if (!next) fingerRef.current = null;
    setDrag(next);
    onTrimChangeRef.current(next);
  }, []);
  const cancel = useCallback(() => update(null), [update]);

  const begin = (itemId: string, edge: TrimEdge) => update(beginTrim(state, itemId, edge));
  const nudge = (frames: number) => {
    if (dragRef.current) update(nudgeTrim(state, dragRef.current, frames, ripple));
  };
  const commit = () => {
    const current = dragRef.current;
    if (!current) return;
    commitTimelineDragGesture(state, commands, current, ripple ? 'trim' : 'selection');
    update(null);
  };

  const beginFinger = (itemId: string, edge: TrimEdge) => {
    const keepOpen = dragRef.current !== null;
    if (!keepOpen) begin(itemId, edge);
    fingerRef.current = {
      keepOpen,
      startDelta: dragRef.current?.deltaF ?? 0,
      points: snapping ? sortTimelineSnapPoints(collectTimelineSnapPoints(state, { excludeItemIds: [itemId] })) : [],
      hold: null,
    };
  };
  const moveFinger = (frames: number, playheadFrame: number, pxPerFrame: number) => {
    const current = dragRef.current;
    const finger = fingerRef.current;
    if (!current || !finger || current.mode === 'move' || current.mode === 'slip') return;
    const rawDelta = finger.startDelta + Math.round(frames);
    const snapped = snapping
      ? snapDraggedEdges({
          mode: current.mode, baseStart: current.baseStart, baseDuration: current.baseDur, rawDelta,
          points: finger.points, thresholdFrames: SNAP_PX / pxPerFrame, hold: finger.hold,
          dynamicPlayheadFrame: playheadFrame,
        })
      : { deltaF: rawDelta, snapAt: null, hold: null };
    finger.hold = snapped.hold;
    const next = nudgeTrim(state, current, snapped.deltaF - current.deltaF, ripple);
    update({ ...next, snapAt: next.deltaF === snapped.deltaF ? snapped.snapAt : null });
  };
  const endFinger = () => {
    const keepOpen = fingerRef.current?.keepOpen;
    fingerRef.current = null;
    if (keepOpen === false) commit();
  };
  /** The system took the finger away: a drag that opened its own trim leaves no trace. */
  const cancelFinger = () => {
    if (fingerRef.current?.keepOpen === false) cancel();
    fingerRef.current = null;
  };

  useEffect(() => {
    // The agent, undo or a neighbour's edit can change the timeline underneath an open session.
    const current = dragRef.current;
    if (!current) return;
    update(trimStillApplies(state, current) ? { ...nudgeTrim(state, current, 0, ripple), snapAt: current.snapAt } : null);
  }, [ripple, state, update]);
  useEffect(() => () => { if (dragRef.current) onTrimChangeRef.current(null); }, []);

  return { drag, dragRef, begin, nudge, commit, cancel, beginFinger, moveFinger, endFinger, cancelFinger };
}
