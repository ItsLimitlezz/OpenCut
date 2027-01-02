# Schedule posts

Choose when a finished video goes out to YouTube, TikTok, Instagram and others, and see what is planned.

**Plan only. Nothing of it is built yet.** Number 11 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Publishing right away to nine networks through Upload-Post, always with a preview and your approval ([publish-tools](../../src/agent/tools/publish-tools.ts)). Only the agent can start it.
- Jobs on the server that survive a restart ([jobs](../../server/headless/jobs.ts)).

## First version

1. A Publish dialog after the export, without the agent.
2. A date, a time and a time zone for each post.
3. A list of planned, finished and failed posts, to change or cancel.
4. Approval when it is planned. Whoever changes the video or the text has to approve again.

## Later

- Repeated jobs, such as one short every Monday.
- A calendar.

## Done when

- A restart at the planned time neither loses a post nor sends it twice.
- It is right on the days when the clocks change.
- All of it is tested with a fake network.

## To know before starting

- Planning needs a computer that is on, so it starts on the server. Whether Upload-Post's own planning is better has to be checked.
