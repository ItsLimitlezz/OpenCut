# Two timelines at once, and a viewer for the source

See two timelines one above the other and copy between them. Look at a clip in its own viewer, mark the part you want, and insert just that.

**Plan only. Nothing of it is built yet.** Number 9 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Several timelines as tabs, and timelines within timelines ([TimelineTabs](../../src/components/timeline/TimelineTabs.tsx), [sequenceGraph](../../src/editor/sequenceGraph.ts)).
- Clips go from the media panel into the timeline and are trimmed there. Only the agent can insert a part of a clip.

## First version

1. A source viewer with In and Out, by mouse, keyboard, touch and controller.
2. Insert, overwrite and append from it, with a choice of picture, sound or both.
3. A second timeline below the first. One of them has the focus, and it is always clear which one.
4. Copy and drag between both.

## Later

- Panels that can be moved to another screen.

## Done when

- Three parts of one long clip are in the timeline without trimming any of them there.
- Each timeline has its own undo, zoom and playhead.

## To know before starting

- The player, the shortcuts and the undo history assume one visible timeline. That has to be taken apart first.
