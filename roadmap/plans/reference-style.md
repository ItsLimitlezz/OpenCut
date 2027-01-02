# Edit in the style of another video

Give it a video whose rhythm you like. It reads the lengths of the shots, the framing and the titles, and suggests a cut of your own footage in that style.

**Plan only. Nothing of it is built yet.** Number 14 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Detection of scenes, search in your media by content, and analysis of the music ([scene detection](../../src/scene-detection/detect.ts), [search](../../src/agent/tools/media-search.ts)).
- Planning of shots as a skill of the agent.

## First version

1. A list of the reference's shots: length, framing, movement, text and beat.
2. A plan that puts one of your shots on each of them, to change before it is applied.
3. Gaps are shown, not filled with something unsuitable.
4. The result is an ordinary timeline with your own clips.

## Later

- Saving a style to use it again.

## Done when

- A reference with twelve shots gives a plan with twelve places.
- No picture or sound of the reference gets into the project.

## To know before starting

- Only for references that you may use, and it copies the rhythm, not the content.
