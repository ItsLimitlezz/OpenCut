// Finds and deletes media that nothing in the library uses. Only the server can say so: a page sees the
// projects of one person, and all of them share one folder.
import type { MediaCleanupResult, UnusedMedia } from '../../shared/hosted-editor.ts';
import { deleteUpload } from '../plugins/upload-route-storage.ts';
import { withSerializedProjectStore } from '../plugins/project-store.ts';
import { r2Config } from '../r2.ts';
import { DAY_MS, isOldUpload, listUploads, MediaUsage, scanLibrary, type StoredUpload } from '../storage/media-usage.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { keptPurgedMedia } from './purged-media.ts';

/** Projects cannot be saved while this many files are checked and deleted. In the cloud each takes its time. */
const atOnce = () => (r2Config() ? 50 : 500);

/**
 * Throws when a part of the library cannot be read, because it may use any file. A file from the last day is
 * left out, together with what was made from it: somebody may be about to use it.
 */
async function findUnused(): Promise<StoredUpload[]> {
  await initializeSqliteProjectStore();
  const uploads = await listUploads(); // First, so that a file which arrives now is not in it.
  const usage = new MediaUsage(uploads.map(({ name }) => name));
  await scanLibrary(usage);
  for (const name of await keptPurgedMedia()) usage.addName(name);
  for (const { name, changedAt } of uploads) if (changedAt > Date.now() - DAY_MS) usage.addName(name);
  return uploads.filter(({ name }) => !usage.has(name));
}

export async function unusedMedia(): Promise<UnusedMedia[]> {
  return (await findUnused()).map(({ name, sizeBytes, changedAt, isReference }) => (
    { name, bytes: sizeBytes, mtimeMs: changedAt, ...(isReference ? { isReference } : {}) }));
}

/** Deletes those of `names` that nothing uses at this moment. No project changes between the look and the end. */
export async function deleteUnusedMedia(names: Iterable<string>): Promise<MediaCleanupResult> {
  const asked = [...new Set(names)];
  const result = { deleted: 0, bytes: 0, kept: 0, failed: 0 };
  while (asked.length) {
    const batch = asked.splice(0, atOnce());
    await withSerializedProjectStore(async () => {
      const unused = new Map((await findUnused()).map((upload) => [upload.name, upload]));
      for (const name of batch) {
        const upload = unused.get(name);
        const done = upload && await deleteUpload(name, { isAllowed: () => isOldUpload(name) }).catch((error: unknown) => {
          console.error(`[headless] could not delete ${name}:`, error);
          return undefined;
        });
        if (done === undefined && upload) result.failed += 1;
        else if (!done) result.kept += 1;
        else {
          result.deleted += 1;
          result.bytes += upload!.sizeBytes;
        }
      }
    });
  }
  return result;
}
