// The folders of the server in Settings: where the projects and the media are, and the wish to have them elsewhere.
// This process only writes that wish down and stops. Docker starts it again, and then server/library-move/run.ts moves.
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { ApprovedPath, ServerMoveProgress, ServerStorage } from '../../shared/hosted-editor.ts';
import { StorageError } from '../data-dir.ts';
import { ApiError, type ErrorCode } from '../headless/contract.ts';
import { freeBytes } from '../headless/job-limits.ts';
import { unfinishedJobs } from '../headless/jobs.ts';
import { filesToCopy } from '../library-move/files.ts';
import { checkPlace, currentChoice, currentPlace, disksOf, isFixed, placeOfChoice } from '../library-move/places.ts';
import { MoveError, readMove, writeMove } from '../library-move/plan.ts';
import { checkSpace } from '../storage-relocation.ts';
import type { WebCall } from './contract.ts';

/** Not 0, for whatever starts only a service again that did not end by itself. */
export const RESTART_EXIT_CODE = 75;

/** As if somebody had stopped the service: what is running gets its answer first. */
const restart = () => {
  process.exitCode = RESTART_EXIT_CODE;
  process.kill(process.pid, 'SIGTERM');
};

const STATUS: Readonly<Partial<Record<MoveError['reason'], ErrorCode>>> = { fixed: 'forbidden', busy: 'conflict', occupied: 'conflict', unreachable: 'unavailable' };

/** What went wrong, for the page, which says it in the language of the person. */
function forPage(error: unknown): unknown {
  if (error instanceof StorageError && error.code === 'STORAGE_RELOCATION_LOW_SPACE') return forPage(new MoveError('low-space', error.message));
  if (!(error instanceof MoveError)) return error;
  console.error('[web] the files of the server stay where they are:', error.message);
  return new ApiError(STATUS[error.reason] ?? 'invalid_request', 'The files of the server cannot be moved there.', { reason: error.reason });
}

async function serverStorage(): Promise<ServerStorage> {
  const { root, media } = currentPlace();
  const free = async (path: string) => freeBytes(path).then((bytes) => (Number.isFinite(bytes) ? bytes : null));
  const move = await readMove();
  return {
    ...currentChoice(),
    fixed: isFixed(),
    freeBytes: { projects: await free(root), media: await free(media) },
    jobs: unfinishedJobs().length,
    error: move?.error ?? null,
  };
}

function choiceIn(value: unknown, name: string): ApprovedPath | null {
  if (value === null) return null;
  const { folder, path } = Object(value) as Record<string, unknown>;
  if (typeof folder === 'string' && typeof path === 'string') return { folder, path };
  throw new ApiError('invalid_request', `${name} must be null or an object with "folder" and "path".`);
}

let isMoving = false;
const BEGINNING: ServerMoveProgress = { moving: { phase: 'copying', doneBytes: 0, totalBytes: 0 } };

async function move(body: WebCall['body']): Promise<string> {
  const choice = { projects: choiceIn(body?.projects, 'projects'), media: choiceIn(body?.media, 'media') };
  if (isFixed()) throw new MoveError('fixed', 'the configuration names the folders.');
  if (isMoving || unfinishedJobs().length) throw new MoveError('busy', 'there are jobs that have not ended.');
  isMoving = true;
  try {
    const before = currentPlace();
    const after = await placeOfChoice(choice);
    if (before.root === after.root && before.media === after.media) throw new ApiError('invalid_request', 'The files are in this folder already.');
    await checkPlace(before, after);
    const id = randomUUID();
    await checkSpace(await filesToCopy({ id, before, after }));
    await writeMove({ version: 1, id, createdAt: Date.now(), state: 'queued', attempts: 0, before, after, disks: await disksOf(after) });
    return id;
  } catch (error) {
    isMoving = false;
    throw error;
  }
}

export async function handleServerStorage({ req, body }: WebCall, res: ServerResponse): Promise<void> {
  try {
    // Once a move is wished for, this process only has to end. Its answer would look as if that were over.
    const answer = req.method === 'POST' ? { move: await move(body) } : isMoving ? BEGINNING : await serverStorage();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    if ('move' in answer) {
      // Also when nobody waits for the answer any more.
      if (res.closed) restart();
      else res.once('close', restart);
    }
    res.end(JSON.stringify(answer));
  } catch (error) {
    throw forPage(error);
  }
}
