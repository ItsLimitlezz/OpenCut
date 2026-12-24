// A trim in progress is one Drag value. The store stays untouched until the value is committed,
// so cancelling is dropping the value and a whole session leaves a single undo step.
import type { Drag } from '../../components/timeline/timelineUtil';
import { trimLimits, type TrimEdge } from '../../components/timeline/timelineTrimLimits';
import { sourceWindowForTimelineRange } from '../../editor/sourceLimit';
import { timelineTrackIds, trackKind, type TimelineItem, type TimelineState } from '../../editor/types';
import { hasOperationalTranscript } from '../../transcript/types';

export type { TrimEdge };

export function beginTrim(state: TimelineState, itemId: string, edge: TrimEdge): Drag {
  const item = state.items.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`cannot trim unknown clip ${itemId}`);
  return {
    id: item.id,
    mode: edge === 'left' ? 'trim-left' : 'trim-right',
    baseStart: item.startFrame,
    baseDur: item.durationInFrames,
    baseTrack: item.track,
    baseSrcIn: item.srcInFrame ?? 0,
    startX: 0,
    deltaF: 0,
    targetTrack: item.track,
    snapAt: null,
  };
}

export function trimEdgeOf(drag: Drag): TrimEdge {
  return drag.mode === 'trim-left' ? 'left' : 'right';
}

/** Move the edge by whole frames, stopping where the commit would stop. */
export function nudgeTrim(state: TimelineState, drag: Drag, frames: number, ripple: boolean): Drag {
  const item = state.items.find((candidate) => candidate.id === drag.id);
  if (!item) return drag;
  const { min, max } = trimLimits(state, item, trimEdgeOf(drag), ripple);
  const deltaF = Math.max(min, Math.min(max, drag.deltaF + Math.round(frames)));
  return { ...drag, deltaF, snapAt: null };
}

/** False once another edit moved the clip: the session's base numbers no longer describe it. */
export function trimStillApplies(state: TimelineState, drag: Drag): boolean {
  const item = state.items.find((candidate) => candidate.id === drag.id);
  return !!item && item.track === drag.baseTrack && item.startFrame === drag.baseStart
    && item.durationInFrames === drag.baseDur && (item.srcInFrame ?? 0) === drag.baseSrcIn;
}

/** Clip timing with the pending trim applied, for previews. */
export function trimmedTiming(
  item: TimelineItem,
  drag: Drag | null,
): { startFrame: number; durationInFrames: number; srcInFrame: number } {
  const srcInFrame = item.srcInFrame ?? 0;
  if (drag?.id !== item.id) {
    return { startFrame: item.startFrame, durationInFrames: item.durationInFrames, srcInFrame };
  }
  if (drag.mode === 'trim-right') {
    return { startFrame: item.startFrame, durationInFrames: item.durationInFrames + drag.deltaF, srcInFrame };
  }
  const durationInFrames = item.durationInFrames - drag.deltaF;
  const sourceItem = item.kind === 'audio' && hasOperationalTranscript(item) ? { ...item, playbackRate: 1 } : item;
  return {
    startFrame: item.startFrame + drag.deltaF,
    durationInFrames,
    srcInFrame: sourceWindowForTimelineRange(sourceItem, drag.deltaF, durationInFrames).startFrame,
  };
}

/** The selected clip when it matches, else the topmost visible picture clip that does, else audio. */
function pickClip(state: TimelineState, selectedId: string | null, matches: (item: TimelineItem) => boolean): string | null {
  const candidates = state.items.filter((item) => !state.tracks?.[item.track]?.locked && matches(item));
  if (selectedId && candidates.some((item) => item.id === selectedId)) return selectedId;
  const tracks = timelineTrackIds(state).filter((id) => !state.tracks?.[id]?.hidden);
  for (const kind of ['video', 'audio'] as const) {
    for (const track of tracks) {
      if (trackKind(state, track) !== kind) continue;
      const hit = candidates.find((item) => item.track === track);
      if (hit) return hit.id;
    }
  }
  return null;
}

/** The clip a split at `frame` cuts, or null when nothing there can be split. */
export function splitTargetAt(state: TimelineState, frame: number, selectedId: string | null): string | null {
  return pickClip(state, selectedId, (item) => frame > item.startFrame && frame < item.startFrame + item.durationInFrames);
}

/** The clip to trim: the selected one wherever it is, else the one under the playhead. */
export function trimTargetAt(state: TimelineState, frame: number, selectedId: string | null): string | null {
  return pickClip(state, selectedId, (item) => item.id === selectedId
    || (frame >= item.startFrame && frame <= item.startFrame + item.durationInFrames));
}
