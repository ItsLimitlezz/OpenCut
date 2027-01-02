# Speed ramps, reverse and freeze frames

Speed that changes within a clip, with a curve to draw. Clips can play backwards, and a frame can be held for as long as you want.

**Plan only. Nothing of it is built yet.** Number 2 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- A clip has one constant speed from 0.1× to 8× ([rateStretch](../../src/editor/rateStretch.ts), [TimelineSpeedControl](../../src/components/timeline/TimelineSpeedControl.tsx)).
- The import from Final Cut replaces a ramp by its average speed and leaves out reversed and frozen clips ([fcpxml walk](../../src/agent/tools/timeline-import-fcpxml-walk.ts)).

## First version

1. One function that says which source frame belongs to which timeline frame. Trim, split, slip, captions, words, multicam and both export routes use it.
2. Freeze frame at the playhead, which is the simplest case.
3. Reverse, played from a file that is prepared in the background, because browsers can't play backwards.
4. A curve editor with points and ready-made ramps.
5. Sound that keeps its pitch or follows the speed, by choice.

## Later

- Real ramps in the import from and export to Final Cut.
- Optical flow for slow motion, see the plan for picture repair.

## Done when

- A ramp shows the same frames in the preview and in the export.
- Splitting in the middle of a ramp changes nothing in the picture.
- Captions stay on their words.
- Undo restores everything.

## To know before starting

- Much code still multiplies by one speed. All of it has to move to the new function before the first ramp is allowed.
