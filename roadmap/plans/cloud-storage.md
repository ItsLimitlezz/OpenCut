# Google Drive, Dropbox and other storage

Import straight from your cloud storage, and save exports back to it.

**Plan only. Nothing of it is built yet.** Number 13 of 25 on the [roadmap](../ROADMAP.md).

## What is there today

- Files from the computer, from a phone, from a link and from approved folders of the server, which can be on a NAS.
- Second copies of the media in Cloudflare R2 ([cloud-media](../../server/web/cloud-media.ts)).

## First version

1. Connect an account, and disconnect it again. Each person sees only their own.
2. Browse and import in the same window as the folders of the server.
3. Save an export to a chosen folder.
4. Downloads and uploads that go on after an interruption.

## Later

- Google Drive first, then Dropbox, then others through WebDAV, such as Nextcloud.

## Done when

- Another member of the server can't see or use the connection.
- A file of 20 GB arrives although the connection was lost twice.

## To know before starting

- Whoever runs a server has to register it with Google or Dropbox once. WebDAV needs none of that and may be the better start.
