// How far a clip edge may be trimmed. The source and predecessor bounds are shared with the
// desktop pointer machine; trimLimits adds every bound that would make a commit fail, for
// callers that step an edge frame by frame and must stop exactly where the commit stops.
import { linkedItemIds } from '../../editor/linkGroups';
import { isWindowedMotionGraphic } from '../../editor/motionGraphicTime';
import { retimePatchForItem } from '../../editor/reducerTimelineHelpers';
import { remainingSourceFrames, sourceFramesToTimelineFrames } from '../../editor/sourceLimit';
import type { TimelineItem, TimelineState } from '../../editor/types';
import { hasOperationalTranscript } from '../../transcript/types';
import { predecessorRightEdge } from './timelineDragCommit';

export type TrimEdge = 'left' | 'right';

function isSourceTimed(item: TimelineItem): boolean {
  return item.kind === 'video' || item.kind === 'audio' || item.kind === 'sequence' || isWindowedMotionGraphic(item);
}

/**
 * The maximum number of frames the right handle can be dragged to the right: the remaining length of the source asset minus the current duration. Unable to determine (picture/MG/
 * Word Driven Audio) Return to Infinity.
 */
export function trimRightSourceCap(state: TimelineState, id: string, baseDur: number): number {
  const it = state.items.find((x) => x.id === id);
  if (!it) return Infinity;
  const limit = remainingSourceFrames(it, it.srcInFrame ?? 0, state.assets);
  return limit === null ? Infinity : limit - baseDur;
}

/**
 * The minimum (most-negative) delta the left handle may reach: it cannot extend
 * past the nearest preceding same-track clip's right edge (or timeline zero).
 * Mirrors commitTrimGesture so the preview does not show an overlap the commit
 * would clamp away.
 */
export function trimLeftFloor(state: TimelineState, id: string, baseStart: number): number {
  const it = state.items.find((x) => x.id === id);
  if (!it) return -baseStart;
  let floor = -baseStart;
  if (isSourceTimed(it)) {
    const wordDriven = it.kind === 'audio' && hasOperationalTranscript(it);
    const sourceBacktrack = wordDriven
      ? (it.srcInFrame ?? 0)
      : sourceFramesToTimelineFrames(it, it.srcInFrame ?? 0);
    floor = Math.max(floor, -Math.floor(sourceBacktrack));
  }
  return Math.max(
    floor,
    predecessorRightEdge(state, id, it.track, baseStart) - baseStart,
  );
}

function successorLeftEdge(state: TimelineState, item: TimelineItem): number {
  const end = item.startFrame + item.durationInFrames;
  let leftEdge = Infinity;
  for (const other of state.items) {
    if (other.id !== item.id && other.track === item.track && other.startFrame >= end) {
      leftEdge = Math.min(leftEdge, other.startFrame);
    }
  }
  return leftEdge;
}

/** Longest duration the reducer accepts, covering both source media and word-driven audio. */
function longestDuration(state: TimelineState, item: TimelineItem): number {
  const requested = Number.MAX_SAFE_INTEGER;
  const { durationInFrames } = retimePatchForItem(state, item, { type: 'retime', id: item.id, durationInFrames: requested });
  return durationInFrames === requested ? Infinity : durationInFrames;
}

/**
 * Allowed deltas, in frames, for one edge of a clip. Linked clips are trimmed by the same amount, so
 * their own neighbours and source count too: the reducer rejects the whole trim when any of them
 * would overlap. With `ripple` the right edge pushes later clips instead of stopping at them, and
 * only the clip itself is resized; the left edge has no ripple commit, so it ignores the flag.
 */
export function trimLimits(
  state: TimelineState,
  item: TimelineItem,
  edge: TrimEdge,
  ripple: boolean,
): { min: number; max: number } {
  const pushesLater = edge === 'right' && ripple;
  const ids = new Set(pushesLater ? [item.id] : linkedItemIds(state, [item.id]));
  const members = state.items.filter((candidate) => ids.has(candidate.id));
  if (members.some((member) => state.tracks?.[member.track]?.locked)) return { min: 0, max: 0 };
  let min = -Infinity;
  let max = Infinity;
  for (const member of members) {
    const shortest = member.durationInFrames - 1;
    if (edge === 'left') {
      min = Math.max(min, trimLeftFloor(state, member.id, member.startFrame));
      // The in-point of a linked clip follows the trimmed clip's, whatever its kind.
      if (isSourceTimed(item)) {
        min = Math.max(min, -Math.floor(sourceFramesToTimelineFrames(member, member.srcInFrame ?? 0)));
      }
      max = Math.min(max, shortest);
    } else {
      const end = member.startFrame + member.durationInFrames;
      min = Math.max(min, -shortest);
      max = Math.min(max, Math.max(0, longestDuration(state, member) - member.durationInFrames));
      if (!pushesLater) max = Math.min(max, successorLeftEdge(state, member) - end);
    }
  }
  // `+ 0` turns -0 into 0, so callers can compare limits exactly.
  return { min: min + 0, max: max + 0 };
}
