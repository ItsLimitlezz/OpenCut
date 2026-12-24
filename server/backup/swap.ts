// Puts prepared files in the place of a library. The plan is on disk before the first file moves, and every
// step can be repeated, so that a restore that is killed at any point is finished by the next one.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { runtimeProfile } from '../runtime-profile.ts';
import { atomicWriteFile, syncDirectory } from '../plugins/project-store-durable.ts';
import { restoreJournal } from '../storage/unfinished-restore.ts';

export interface Move {
  /** The new file or folder. Without one, the old one only goes away. */
  readonly from?: string;
  readonly to: string;
  /** Where the old one is kept. On the same disk, like `from`. */
  readonly aside: string;
}

export interface Swap<Report> {
  readonly moves: readonly Move[];
  /** Removed at the end. */
  readonly folders: readonly string[];
  readonly report: Report;
}

async function moveTo(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

/** Go on with a swap. Its journal must exist. */
async function finish<Report>({ moves, folders, report }: Swap<Report>): Promise<Report> {
  for (const { from, to, aside } of moves) {
    // The new one only takes its place after the old one has left, so where `from` is gone, all is done.
    if (from !== undefined && !existsSync(from)) continue;
    if (existsSync(to)) await moveTo(to, aside);
    if (from !== undefined) await moveTo(from, to);
  }
  for (const folder of new Set(moves.flatMap(({ to, aside }) => [dirname(to), dirname(aside)]))) if (existsSync(folder)) await syncDirectory(folder);
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
  const journal = restoreJournal(runtimeProfile().rootDir);
  await rm(journal);
  await syncDirectory(dirname(journal));
  return report;
}

export async function swapIn<Report>(swap: Swap<Report>): Promise<Report> {
  await atomicWriteFile(restoreJournal(runtimeProfile().rootDir), JSON.stringify(swap));
  return finish(swap);
}

/** Undefined when no restore was interrupted. */
export async function finishInterruptedSwap<Report>(): Promise<Report | undefined> {
  const text = await readFile(restoreJournal(runtimeProfile().rootDir), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return text === undefined ? undefined : finish(JSON.parse(text) as Swap<Report>);
}
