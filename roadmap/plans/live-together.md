# Edit together at the same time

Two or more people work in the same project at once and see each other.

**Plan only. Nothing of it is built yet.** Number 18 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Accounts, roles and projects that are shared.
- One person edits at a time. Others watch and can take over ([writerSeat](../../src/hosted/writerSeat.ts)).
- Comments in the project.

## First version

1. See who is there, where their playhead is and what they have selected.
2. Changes to different clips are merged at once.
3. Changes to the same clip are shown to both, and one of them chooses.
4. Undo takes back only your own steps.
5. The agent counts as one of the people.

## Later

- Talking or writing within the project.

## Done when

- Two browsers edit for ten minutes with a bad connection and end with the same project.
- Nobody loses a change without being told.

## To know before starting

- Saving today replaces the whole document. Merging needs every change as a step of its own, which is the largest part of this work.
