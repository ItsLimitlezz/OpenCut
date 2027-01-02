# Change motion graphics directly in the picture

Click on a word, a shape or a logo in a graphic and move it, resize it or recolour it, as in a design program.

**Plan only. Nothing of it is built yet.** Number 20 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Graphics are written by the agent and changed through fields in the inspector ([mg-code-tools](../../src/agent/tools/mg-code-tools.ts), [PropSchemaField](../../src/components/inspector/PropSchemaField.tsx)).
- The graphic as a whole can be moved and scaled.

## First version

1. Graphics name their parts, and the inspector lists them.
2. Click to select a part. Drag to move it, with guides.
3. Change text in place.
4. The agent knows which part you have selected, so that “make this bigger” works.

## Later

- Timing of single parts on the timeline.

## Done when

- All bundled templates can be changed this way, or say that they can't.
- Preview and export agree.

## To know before starting

- Graphics are code. Their changes have to be saved beside the code, so that the next change by the agent doesn't lose them.
