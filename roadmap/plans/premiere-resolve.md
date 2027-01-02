# Exchange projects with Premiere Pro and DaVinci Resolve

Open a cut from Premiere Pro or Resolve here, and hand one over to them. A list shows beforehand what can't be carried over.

**Plan only. Nothing of it is built yet.** Number 7 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Import of FCPXML and EDL, which reports what it skipped ([import](../../src/agent/tools/timeline-import-tools.ts)). Only the agent can start it.
- Export as FCPXML, also in a form for Resolve ([fcpxml](../../src/export/fcpxml.ts)), and as a CapCut draft ([jianying-export](../../server/external-agent/jianying-export.ts)).

## First version

1. A dialog for the import: choose the sequence, see what would change or be lost, and find missing files again.
2. Import and export of the older Final Cut XML, which Premiere Pro and Resolve both read.
3. Tests that open the files in the real programs.

## Later

- Their own project files, each tested on its own.
- Import of CapCut drafts.

## Done when

- A cut with two video tracks, dissolves and sound levels arrives in Premiere Pro and in Resolve at the right frames.
- Everything that isn't carried over is in the list.

## To know before starting

- Needs somebody with Premiere Pro and Resolve to try the files. An XML file must not be called a Premiere project.
