# Cut a recording in all its clips at once

When you cut, split or delete words in a recording, the screen, the camera and the sound are all cut at the same place. Cursor zooms and titles for the steps make a tutorial out of it.

**Plan only. Nothing of it is built yet.** Number 4 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Recording puts the screen and the camera into the timeline as linked clips ([placeTake](../../src/recording/placeTake.ts)).
- Linked clips move and trim together ([linkGroups](../../src/editor/linkGroups.ts)).
- Splitting acts on one clip only ([reducerTimeline](../../src/editor/reducerTimeline.ts)), and so do cuts by words. The other clip then no longer fits.

## First version

1. Split, ripple delete and cuts by words act on all linked clips, as one step to undo. A key held down acts on one clip only.
2. Removing pauses does the same.
3. Layouts for screen and camera in one click: small camera in a corner, side by side, only the screen, only the camera.
4. Zooms to where the mouse was clicked, suggested and editable.

## Later

- Titles for the steps of a tutorial.
- A demo that an agent performs and records, under supervision.

## Done when

- After fifty random cuts by words, the camera and the screen still show the same moment.
- Clips that aren't linked behave as before.
- Undo brings back every clip in one step.

## To know before starting

- A browser can't see mouse clicks in other programs. The zooms need the desktop app, or a guess from the picture.
