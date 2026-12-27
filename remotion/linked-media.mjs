// The file server of a render answers 404 for a link to a file, and has no option against that. Media that stay
// where they are, outside of the uploads, reach a render only as links: see
// server/plugins/export-reference-materialization.ts. Exactly those are let through here, so that a render
// gets the file and not the folder around it.
import { promises } from 'node:fs';

const LINK = /[\\/]export-references[\\/][0-9a-f-]{36}[\\/][^\\/]+$/;
const { lstat } = promises;

promises.lstat = async (path, options) => {
  const stats = await lstat(path, options);
  return stats.isSymbolicLink() && LINK.test(String(path)) ? promises.stat(path, options) : stats;
};
