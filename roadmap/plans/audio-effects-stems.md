# Audio effects and separate voice, music and sounds

Effects for sound, such as echo, room, telephone, high and low pass. And a clip can be taken apart into voice, music and other sounds, each on a track of its own.

**Plan only. Nothing of it is built yet.** Number 5 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Voice isolation makes one version of a clip with only the voice ([isolate-voice](../../server/plugins/isolate-voice.ts)).
- Effects exist for the picture only.

## First version

1. A chain of effects per clip and per track, in the engine of the audio mixer.
2. Echo, reverb, high and low pass, telephone, chorus and distortion, each with a few controls and presets.
3. Separation into voice, music and the rest as a job in the background. The original stays.
4. The same in the handheld version and for the agent.

## Later

- Separate instruments.
- Changing an effect over time with keyframes.

## Done when

- Every effect sounds the same in the preview and in the export.
- The separated parts together sound like the original.
- It works on a server without a graphics card, or says beforehand how long it will take.

## To know before starting

- Depends on the audio mixer.
- The licence of the model for the separation has to allow use in an open source program.
