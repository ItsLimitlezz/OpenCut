# Match colours, and correct one colour only

Give a shot the look of another one. Change only the sky or the skin. Handle Log and HDR footage correctly from import to export.

**Plan only. Nothing of it is built yet.** Number 8 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Automatic grading, scopes, wheels, levels, LUTs and film looks ([autoGrade](../../src/color/autoGrade.ts), [scopes](../../src/color/scopes.ts), [effects](../../src/gl/fx/effects.ts)).
- An effect that selects one colour range.

## First version

1. Curves, also for single colours.
2. Match to another shot, as a grade that you can adjust.
3. Grades for a part of the picture, with the masks from their own plan.
4. A grade for a whole track or the whole timeline.
5. Copy a grade to several clips.

## Later

- Camera Log formats, recognised by themselves.
- HDR from import to export.

## Done when

- A chart filmed with two cameras measures nearly the same after matching.
- Preview and export show the same colours on every export route.

## To know before starting

- Grades for a part of the picture depend on the plan for masks. HDR touches the whole path of the picture and should be a step of its own.
