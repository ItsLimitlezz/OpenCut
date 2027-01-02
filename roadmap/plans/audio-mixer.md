# Audio mixer

A Mixer panel with a strip for every track, and a master. Each strip has a fader, pan, mute, solo and a level meter, and holds an EQ, a compressor, a gate and a limiter.

**Plan only. Nothing of it is built yet.** Number 1 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Clips have a volume, fades and keyframes ([TimelineMediaLayer](../../src/editor/TimelineMediaLayer.tsx)).
- Tracks can be muted and can duck the music under speech ([trackTypes](../../src/editor/trackTypes.ts)).
- Loudness of selected clips can be made equal ([loudness](../../src/audio/loudness.ts)).
- There is no pan, EQ, compressor, limiter, meter, bus or master.

## First version

1. Mixer settings per track and for the master in the project format, with undo and a migration for existing projects.
2. One sound engine for the preview and for every export route, so that both sound the same.
3. Fader, pan, mute, solo and meters. Then a six-band EQ, compressor, gate and limiter per strip.
4. Buses for dialogue, music and effects, which the tracks are sent to.
5. The same panel on the handheld, usable with a controller.
6. A tool for the agent: read and set the mix.

## Later

- Presets for voice, podcast and music.
- Loudness targets for the master, such as -14 LUFS.

## Done when

- A mix of speech and music measures the same in the preview and in the exported file.
- Projects from before sound exactly as they did.
- Playback stays smooth on a handheld with eight tracks.

## To know before starting

- Exports today let Remotion and FFmpeg mix the sound, and the preview plays media elements. Neither runs an EQ. The first step is to choose the one engine.
