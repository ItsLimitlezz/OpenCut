# Repair the picture

Smooth slow motion from normal footage, less flicker, less noise, and light retouching of faces.

**Plan only. Nothing of it is built yet.** Number 10 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Stabilising and tracking ([tracking](../../src/tracking/MotionTrackingDialog.tsx)).
- Blur, clarity and motion blur as effects.

## First version

1. Slow motion with calculated frames in between, as a job in the background.
2. Less flicker from lamps and screens.
3. Less noise in dark footage.
4. Each one makes a new version of the clip. The original stays, and you can go back.

## Later

- Retouching skin.
- Correcting where somebody looks.
- Making small videos bigger.

## Done when

- A moving test picture at quarter speed has no double edges.
- A server without a graphics card says beforehand how long it will take.
- A job survives a restart.

## To know before starting

- Which methods run on an ordinary processor, and which need a graphics card or a paid provider. Comes after speed ramps.
