import assert from 'node:assert/strict';
import type { AtomicAction } from '../editor/reducerActions';
import { historyReduce, type History } from '../editor/reducerHistory';
import { activeTimeline, trackAlias, type MediaAsset, type ProjectDoc, type TimelineItem, type TrackFlags } from '../editor/types';
import { placeTake, type RecordedClip } from './placeTake';

const item = (id: string, track: string, startFrame: number, durationInFrames: number): TimelineItem => ({
  id, track, startFrame, durationInFrames, kind: 'solid', name: id, props: {},
});
const project = (items: TimelineItem[] = [], tracks: Record<string, TrackFlags> = {}): ProjectDoc => ({
  version: 3, assets: [], mediaFolders: [], activeTimelineId: 'tl',
  timelines: [{
    id: 'tl', name: 'One', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null, items,
    trackOrder: ['V2', 'V1', 'A1', 'A2'], tracks,
  }],
} as unknown as ProjectDoc);
const clip = (role: RecordedClip['role'], durationInFrames: number, delay = 0): RecordedClip => ({
  role, delay,
  asset: { id: `asset-${role}`, name: role, kind: role === 'voice' ? 'audio' : 'video', src: `/media/uploads/${role}.webm`, durationInFrames } as MediaAsset,
});

/** Places it on the live project, as one command. */
function place(doc: ProjectDoc, clips: RecordedClip[], startFrame: number) {
  const actions: AtomicAction[] = placeTake(doc, clips, startFrame);
  const before: History = { past: [], present: doc, future: [] };
  const after = historyReduce(before, { type: 'batch', actions, label: 'Add recording' });
  const timeline = activeTimeline(after.present);
  const placed = clips.map(({ asset }) => timeline.items.find(({ sourceAssetId }) => sourceAssetId === asset.id)!);
  assert.ok(placed.every(Boolean), 'every part is in the timeline');
  assert.equal(after.past.length, 1, 'one step in the history');
  assert.equal(historyReduce(after, { type: 'undo' }).present, doc, 'undo takes all of it away');
  return { timeline, placed, on: placed.map(({ track }) => trackAlias(timeline, track)) };
}
const shape = ({ startFrame, durationInFrames, srcInFrame = 0 }: TimelineItem) => [startFrame, durationInFrames, srcInFrame];

{
  const { placed, on } = place(project(), [clip('voice', 90)], 45);
  assert.deepEqual([on, placed.map(shape)], [['A1'], [[45, 90, 0]]], 'a voice goes to the first sound track, where the playhead was');
}
{
  // The camera began 200 ms after the screen: that much of the screen is cut off, and both end together.
  const { placed: [screen, camera], on, timeline } = place(project(), [clip('screen', 300), clip('camera', 290, 200)], 10);
  assert.deepEqual(on, ['V1', 'V2']);
  assert.deepEqual([shape(screen!), shape(camera!)], [[10, 290, 6], [10, 290, 0]]);
  assert.equal(screen!.transform, undefined);
  const { scale, x, y } = camera!.transform!;
  assert.ok(scale! < 0.4 && x! > 0 && y! > 0, 'the camera is small, at the bottom right');
  assert.deepEqual(timeline.linkGroups?.map(({ itemIds, mode }) => [itemIds, mode]), [[[screen!.id, camera!.id], 'linked']]);
  assert.deepEqual(timeline.selectedIds, [screen!.id, camera!.id]);
}
{
  const { placed } = place(project(), [clip('screen', 296), clip('camera', 300)], 0);
  assert.deepEqual(placed.map(shape), [[0, 296, 0], [0, 296, 0]], 'a few pictures more at the end are cut off');
  const { placed: parts } = place(project(), [clip('screen', 200), clip('camera', 300)], 0);
  assert.deepEqual(parts.map(shape), [[0, 200, 0], [0, 300, 0]], 'but never a second of what somebody said');
}
{
  const { on } = place(project([item('a', 'V1', 0, 100)]), [clip('screen', 60)], 50);
  assert.deepEqual(on, ['V2'], 'V1 has no room there');
  const after = place(project([item('a', 'V1', 0, 100)]), [clip('screen', 60)], 100);
  assert.deepEqual(after.on, ['V1'], 'the room begins where the clip ends');
}
{
  const { on, timeline } = place(project([item('a', 'V1', 0, 100)]), [clip('screen', 60), clip('camera', 60)], 50);
  assert.deepEqual([on, timeline.trackOrder!.length], [['V2', 'V3'], 5], 'the camera is above the screen, on a new track');
}
{
  const { on } = place(project([item('b', 'V2', 0, 100)]), [clip('screen', 60), clip('camera', 60)], 50);
  assert.deepEqual(on, ['V1', 'V3'], 'the camera is above everything that is there');
}
{
  const { on } = place(project([], { A1: { kind: 'audio', locked: true }, V1: { kind: 'video', hidden: true } }), [clip('voice', 30)], 0);
  assert.deepEqual(on, ['A2'], 'a locked track stays as it is');
  assert.deepEqual(place(project([], { V1: { kind: 'video', hidden: true } }), [clip('camera', 30)], 0).on, ['V2'], 'nobody would see it on a hidden track');
}
{
  const { on, timeline } = place(project([item('a', 'A1', 0, 50), item('b', 'A2', 0, 50)]), [clip('voice', 30)], 10);
  assert.deepEqual([on, timeline.trackOrder!.length], [['A3'], 5]);
}
console.log('place take ok');
