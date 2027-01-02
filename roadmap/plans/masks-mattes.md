# Masks, and text behind a person

Show an effect or a clip only in a part of the picture, with shapes that you draw and that follow movement. Put text behind a person.

**Plan only. Nothing of it is built yet.** Number 6 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- A circle and a rectangle exist as effects ([effects](../../src/gl/fx/effects.ts)), and a chroma key.
- People can be cut out into a new video on a solid colour ([person-matte](../../src/agent/tools/person-matte.ts)), so nothing can be put behind them later.
- Objects and areas can be tracked ([tracking](../../src/tracking/MotionTrackingDialog.tsx)).

## First version

1. Masks on every clip and effect: rectangle, ellipse and free shape, with a soft edge, inverted if wanted, with keyframes.
2. A mask can follow a tracked object.
3. One clip as the matte of another, by its brightness or its transparency.
4. Cutting out a person as a matte with real transparency, which can be corrected.
5. Text behind a person in one step.

## Later

- Several people or objects at once.
- Painting corrections into a matte.

## Done when

- A moving person covers the text correctly at their edges.
- Preview, browser export and server export show the same pixels.
- Shapes can be drawn by touch and with a controller.

## To know before starting

- Videos with transparency are big. Where the mattes are stored, and when they are cleaned up, has to be decided.
