# Dub a video into another language

Translate what is said and speak it in the new language, with a voice for each speaker, in time with the picture. The original stays in the project.

**Plan only. Nothing of it is built yet.** Number 3 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Transcripts with speakers, and translated captions ([translate](../../src/captions/translate.ts)).
- Speech from several providers ([voice](../../src/generate/voice.ts)).
- Voice isolation, which separates speech from the rest ([isolate-voice](../../server/plugins/isolate-voice.ts)).

## First version

1. A table with the original and the translation line by line, which you correct before anything is paid for.
2. A voice for each speaker, with a sample to listen to.
3. An estimate of the cost, and your approval, before the first paid request.
4. Each line on a new track, fitted to the time of the original: a shorter wording first, then a slightly different speed.
5. The background sound of the original stays under the new voices.
6. Captions in one or both languages.

## Later

- Several languages at once.
- The speaker's own voice and matching lips, see the plan for voices and avatars.

## Done when

- A clip with two speakers is dubbed from start to end with a fake provider.
- No line runs into the next.
- A crash in the middle pays for nothing twice.
- Deleting the dub restores the project as it was.

## To know before starting

- Which provider and which languages come first.
