// The timeline as clients read it, for a live project and for a stored version.
// Built from the agent tools' projection, which leaves out host file paths.
import {
  timelineTrackIds,
  trackAlias,
  trackKind,
  type ProjectDoc,
  type Timeline,
} from '../../src/editor/types.ts';
import { projectTimelineItem } from '../../src/agent/tools/timeline-item-projection.ts';
import { ApiError, type JsonObject } from './contract.ts';
import { PAGE, page, type PageArguments } from './schema.ts';

/** Spread into the properties of an operation that returns a timeline. */
export const TIMELINE_PROPERTIES = {
  timelineId: { type: 'string', minLength: 1, maxLength: 200, description: 'Timeline to read. Default: the active one.' },
  trackId: { type: 'string', minLength: 1, maxLength: 200, description: 'Only items on this track.' },
  ...PAGE,
};

export interface TimelineArguments extends PageArguments {
  readonly timelineId?: string;
  readonly trackId?: string;
}

function durationOf(timeline: Timeline): number {
  return timeline.items.reduce((end, item) => Math.max(end, item.startFrame + item.durationInFrames), 0);
}

export function timelineView(doc: ProjectDoc, args: TimelineArguments): JsonObject {
  const timeline = doc.timelines.find((candidate) => candidate.id === (args.timelineId ?? doc.activeTimelineId))
    ?? (args.timelineId ? undefined : doc.timelines[0]);
  if (!timeline) throw new ApiError('not_found', `No timeline ${args.timelineId ?? ''} in this project.`);
  const trackIds = timelineTrackIds(timeline);
  if (args.trackId && !trackIds.includes(args.trackId)) {
    throw new ApiError('not_found', `No track ${args.trackId} on this timeline.`);
  }
  const items = timeline.items
    .filter((item) => !args.trackId || item.track === args.trackId)
    .sort((left, right) => (
      trackIds.indexOf(left.track) - trackIds.indexOf(right.track) || left.startFrame - right.startFrame
    ));
  const { entries, nextOffset } = page(items, args);
  return {
    timeline: {
      id: timeline.id,
      name: timeline.name,
      active: timeline.id === doc.activeTimelineId,
      fps: timeline.fps,
      width: timeline.width,
      height: timeline.height,
      durationInFrames: durationOf(timeline),
      itemCount: timeline.items.length,
      tracks: trackIds.map((id) => ({ id, alias: trackAlias(timeline, id), kind: trackKind(timeline, id) })),
      transitions: (timeline.transitions ?? []).map((transition) => ({
        id: transition.id,
        type: transition.type,
        trackId: transition.trackId,
        durationInFrames: transition.durationInFrames,
        outgoingItemId: transition.outgoingItemId,
        incomingItemId: transition.incomingItemId,
      })),
    },
    items: entries.map((item) => ({
      ...projectTimelineItem(item, timeline, doc.assets),
      props: item.props ?? null,
      effects: (item.effects ?? []).map(({ id, assetId, overrides }) => ({ id, assetId, overrides: overrides ?? {} })),
    })),
    nextOffset,
    timelines: doc.timelines.map((other) => ({
      id: other.id,
      name: other.name,
      active: other.id === doc.activeTimelineId,
      itemCount: other.items.length,
      durationInFrames: durationOf(other),
    })),
  };
}
