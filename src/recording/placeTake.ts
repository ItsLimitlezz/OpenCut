// Puts a recording into the timeline: where the playhead was, on tracks with room, the camera above the screen.
import { layoutSlots, placeInSlot } from '../editor/layouts';
import { projectReduce } from '../editor/reduce';
import { isHistoryControlAction, type AtomicAction } from '../editor/reducerActions';
import { buildCommands } from '../editor/storeCommandBuilder';
import {
  activeTimeline, timelineTrackIds, trackKind, type MediaAsset, type ProjectDoc, type TimelineState, type TrackId,
} from '../editor/types';
import type { RecordedRole } from './settings';

export interface RecordedClip {
  readonly role: RecordedRole;
  readonly asset: MediaAsset;
  /** Milliseconds after the first part. */
  readonly delay: number;
}

/** The nearest track that can take the clip: from the bottom up for pictures, from the top down for sound. */
function trackWithRoom(state: TimelineState, kind: 'video' | 'audio', start: number, length: number, above?: TrackId): TrackId | null {
  const lane = timelineTrackIds(state).filter((id) => trackKind(state, id) === kind);
  const order = kind === 'video' ? lane.toReversed() : lane;
  return order.slice(above === undefined ? 0 : order.indexOf(above) + 1).find((id) => {
    const { locked, hidden, muted } = state.tracks?.[id] ?? {};
    return !locked && !hidden && !muted && !state.items.some((item) => (
      item.track === id && item.startFrame < start + length && item.startFrame + item.durationInFrames > start));
  }) ?? null;
}

/**
 * The changes that place a recording, for one step in the history. All its clips begin at `startFrame`: what the
 * first one has more at its beginning is cut off, so that they show the same moment.
 */
export function placeTake(doc: ProjectDoc, recorded: readonly RecordedClip[], startFrame: number): AtomicAction[] {
  const actions: AtomicAction[] = [];
  let draft = doc;
  const commands = buildCommands((action) => {
    if (isHistoryControlAction(action)) return;
    actions.push(...(action.type === 'batch' ? action.actions : [action]));
    draft = projectReduce(draft, action);
  }, () => draft);

  const { fps } = activeTimeline(doc);
  const latest = Math.max(...recorded.map(({ delay }) => delay));
  const clips = recorded.map((clip) => ({ ...clip, skipped: Math.round((latest - clip.delay) * fps / 1000) }));
  const lengths = clips.map(({ asset, skipped }) => Math.max(1, asset.durationInFrames - skipped));
  // They end together, unless one has much more: then the other one lost its end, and nothing else must go.
  const shortest = Math.min(...lengths);
  const isEven = Math.max(...lengths) - shortest < fps / 2;

  let below: TrackId | undefined;
  const itemIds = clips.map(({ role, asset, skipped }, index) => {
    const length = isEven ? shortest : lengths[index]!;
    const kind = role === 'voice' ? 'audio' : 'video';
    const track = trackWithRoom(activeTimeline(draft), kind, startFrame, length, below) ?? commands.createTrack(kind);
    if (kind === 'video') below = track;
    return commands.addMediaItem(asset, {
      track, startFrame, durationInFrames: length, ...(skipped && { srcInFrame: skipped }),
    });
  });
  const camera = clips.findIndex(({ role }) => role === 'camera');
  if (clips.length > 1) {
    commands.setItemTransform(itemIds[camera]!, placeInSlot(layoutSlots('pip').inset!));
    commands.batch([{ type: 'linkItems', id: `link_${crypto.randomUUID()}`, itemIds, mode: 'linked' }]);
    commands.selectItems(itemIds);
  }
  return actions;
}
