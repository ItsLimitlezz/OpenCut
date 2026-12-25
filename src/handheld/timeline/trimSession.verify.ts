// Trim limits, sessions and split targets against the real reducer and history.
import assert from 'node:assert/strict';
import { commitTimelineDragGesture } from '../../components/timeline/timelineDragCommit';
import { trimLimits } from '../../components/timeline/timelineTrimLimits';
import { historyReduce, type History } from '../../editor/reduce';
import { buildCommands } from '../../editor/storeCommandBuilder';
import { activeEditorState, type ProjectDoc, type TimelineItem, type TimelineState } from '../../editor/types';
import { beginTrim, nudgeTrim, splitTargetAt, trimStillApplies, trimTargetAt, trimmedTiming, type TrimEdge } from './trimSession';

const video = (id: string, startFrame: number, durationInFrames: number, patch: Partial<TimelineItem> = {}): TimelineItem => ({
  id, name: id, kind: 'video', track: 'V1', src: '/a.mp4', startFrame, durationInFrames, srcInFrame: 0, ...patch,
});

function project(items: TimelineItem[], patch: Partial<TimelineState> = {}) {
  let history: History = {
    past: [], future: [], present: {
      version: 3, mediaFolders: [], activeTimelineId: 't',
      assets: [{ id: 'asset', name: 'a', kind: 'video', src: '/a.mp4', durationInFrames: 300 }],
      timelines: [{
        id: 't', name: 't', order: 0, fps: 30, width: 1920, height: 1080, selectedId: null, items,
        tracks: { V1: { kind: 'video' }, V2: { kind: 'video' }, A1: { kind: 'audio' } }, trackOrder: ['V2', 'V1', 'A1'], ...patch,
      }],
    } as unknown as ProjectDoc,
  };
  const commands = buildCommands((action) => { history = historyReduce(history, action); }, () => history.present);
  return {
    commands,
    get state() { return activeEditorState(history.present); },
    get doc() { return history.present; },
    get undoSteps() { return history.past.length; },
    item(id: string) { return this.state.items.find((candidate) => candidate.id === id)!; },
  };
}

function limits(p: ReturnType<typeof project>, id: string, edge: TrimEdge, ripple = false) {
  return trimLimits(p.state, p.item(id), edge, ripple);
}

// ── limits ──────────────────────────────────────────────────────────────────
{
  // 300 source frames, 40 used before the clip and 200 inside it leave 60 after it.
  const p = project([video('a', 100, 200, { srcInFrame: 40 })]);
  assert.deepEqual(limits(p, 'a', 'right'), { min: -199, max: 60 }, 'the source end stops the right edge');
  assert.deepEqual(limits(p, 'a', 'left'), { min: -40, max: 199 }, 'the source start stops the left edge');
}
{
  const p = project([video('a', 100, 50, { srcInFrame: 40, playbackRate: 2 })]);
  assert.deepEqual(limits(p, 'a', 'right'), { min: -49, max: 80 }, 'a 2x clip uses two source frames per frame');
  assert.deepEqual(limits(p, 'a', 'left'), { min: -20, max: 49 });
}
{
  const p = project([
    video('before', 0, 90), video('a', 100, 50, { srcInFrame: 100 }), video('after', 160, 30),
    video('elsewhere', 152, 30, { track: 'V2' }),
  ]);
  assert.deepEqual(limits(p, 'a', 'left'), { min: -10, max: 49 }, 'the clip before stops the left edge');
  assert.deepEqual(limits(p, 'a', 'right'), { min: -49, max: 10 }, 'the clip after stops the right edge, other tracks do not');
  assert.deepEqual(limits(p, 'a', 'right', true), { min: -49, max: 150 }, 'rippling pushes later clips, so only the source stops it');
  assert.deepEqual(limits(p, 'a', 'left', true), limits(p, 'a', 'left'), 'the left edge never ripples');
}
{
  const p = project([video('a', 0, 100, { kind: 'image' })]);
  assert.deepEqual(limits(p, 'a', 'right'), { min: -99, max: Infinity }, 'pictures have no source end');
  assert.deepEqual(limits(p, 'a', 'left'), { min: 0, max: 99 }, 'nothing starts before the timeline');
}
{
  // Linked sound is trimmed along, so its own neighbour stops the picture too.
  const p = project([
    video('v', 100, 50, { srcInFrame: 100 }), video('s', 100, 50, { srcInFrame: 100, kind: 'audio', track: 'A1' }),
    video('music', 155, 20, { kind: 'audio', track: 'A1' }),
  ], { linkGroups: [{ id: 'g', mode: 'linked', itemIds: ['v', 's'], anchorItemId: 'v' }] } as unknown as Partial<TimelineState>);
  assert.deepEqual(limits(p, 'v', 'right'), { min: -49, max: 5 }, 'the neighbour of the linked sound counts');
  let drag = nudgeTrim(p.state, beginTrim(p.state, 'v', 'right'), 40, false);
  commitTimelineDragGesture(p.state, p.commands, drag, 'selection');
  assert.equal(p.item('v').durationInFrames, 55, 'the reducer accepts exactly the limit');
  assert.equal(p.item('s').durationInFrames, 55);
  drag = { ...beginTrim(p.state, 'v', 'right'), deltaF: 1 };
  commitTimelineDragGesture(p.state, p.commands, drag, 'selection');
  assert.equal(p.item('v').durationInFrames, 55, 'and rejects one frame more');
}
{
  const p = project([video('a', 100, 50)], { tracks: { V1: { kind: 'video', locked: true } } });
  assert.deepEqual(limits(p, 'a', 'right'), { min: 0, max: 0 }, 'a locked track cannot be trimmed');
}

// ── every reachable delta commits exactly what the preview showed ──────────
for (const edge of ['left', 'right'] as const) {
  for (const ripple of edge === 'right' ? [false, true] : [false]) {
    for (const frames of [-999, -7, 3, 999]) {
      const p = project([video('before', 0, 80), video('a', 100, 50, { srcInFrame: 33 }), video('after', 170, 30)]);
      const drag = nudgeTrim(p.state, beginTrim(p.state, 'a', edge), frames, ripple);
      const preview = trimmedTiming(p.item('a'), drag);
      commitTimelineDragGesture(p.state, p.commands, drag, ripple ? 'trim' : 'selection');
      const { startFrame, durationInFrames, srcInFrame } = p.item('a');
      assert.deepEqual({ startFrame, durationInFrames, srcInFrame }, preview, `${edge} ${frames} ripple=${ripple}`);
      assert.equal(p.undoSteps, 1, `${edge} ${frames} ripple=${ripple} is one undo step`);
      assert.equal(p.item('after').startFrame, ripple ? 170 + drag.deltaF : 170);
    }
  }
}

// ── a session: many nudges, one undo step; cancelling leaves no trace ───────
{
  const p = project([video('a', 100, 50, { srcInFrame: 40 })]);
  const before = p.doc;
  let drag = beginTrim(p.state, 'a', 'left');
  for (let i = 0; i < 3; i += 1) drag = nudgeTrim(p.state, drag, 1, false);
  assert.equal(drag.deltaF, 3);
  assert.equal(p.doc, before, 'nudging, and so cancelling, never touches the project');
  commitTimelineDragGesture(p.state, p.commands, drag, 'selection');
  assert.equal(p.undoSteps, 1);
  assert.deepEqual([p.item('a').startFrame, p.item('a').durationInFrames, p.item('a').srcInFrame], [103, 47, 43]);
  assert.equal(trimStillApplies(p.state, drag), false, 'the base numbers are stale after an edit');
  p.commands.undo();
  assert.deepEqual(p.state.items, activeEditorState(before).items, 'one undo restores the clip');
  assert.equal(trimStillApplies(p.state, drag), true);
}
assert.throws(() => beginTrim(project([]).state, 'gone', 'left'), /unknown clip/);

// ── split and trim targets ──────────────────────────────────────────────────
{
  const p = project([
    video('low', 0, 100), video('top', 0, 50, { track: 'V2' }), video('sound', 0, 120, { kind: 'audio', track: 'A1' }),
  ]);
  assert.equal(splitTargetAt(p.state, 25, null), 'top', 'without a selection the topmost picture is cut');
  assert.equal(splitTargetAt(p.state, 25, 'low'), 'low', 'the selected clip wins');
  assert.equal(splitTargetAt(p.state, 75, 'top'), 'low', 'a selection elsewhere does not block the cut');
  assert.equal(splitTargetAt(p.state, 110, null), 'sound');
  assert.equal(splitTargetAt(p.state, 0, null), null, 'a clip edge cannot be cut');
  assert.equal(splitTargetAt(p.state, 100, 'low'), 'sound');
  assert.equal(trimTargetAt(p.state, 0, null), 'top', 'at the first frame there is something to trim');
  assert.equal(trimTargetAt(p.state, 110, 'low'), 'low', 'the selected clip is trimmed from anywhere');
  const hidden = project([video('low', 0, 100), video('top', 0, 50, { track: 'V2' })], {
    tracks: { V1: { kind: 'video' }, V2: { kind: 'video', hidden: true } },
  });
  assert.equal(splitTargetAt(hidden.state, 25, null), 'low', 'an invisible clip is not cut by surprise');
  const locked = project([video('low', 0, 100)], { tracks: { V1: { kind: 'video', locked: true } } });
  assert.equal(splitTargetAt(locked.state, 25, 'low'), null);
}

console.log('trimSession.verify: limits, one-undo sessions and split targets passed');
