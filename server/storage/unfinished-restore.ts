// While server/backup/swap.ts puts a restored library in its place, the folder holds parts of two
// libraries. The journal exists for exactly that time, so nothing may open the library while it is there.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const restoreJournal = (rootDir: string) => join(rootDir, 'restore.json');

export class UnfinishedRestoreError extends Error {
  override readonly name = 'UnfinishedRestoreError';
}

export function assertNoUnfinishedRestore(rootDir: string): void {
  if (!existsSync(restoreJournal(rootDir))) return;
  throw new UnfinishedRestoreError('A restore of this library was interrupted. Finish it with: occ backup restore');
}
