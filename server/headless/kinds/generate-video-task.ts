// The part of a paid video that runs in the worker. It sends the request at most once, then follows
// the task of the provider for as long as that may still bring the video that was paid for.
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ResultDownloadError } from '../../plugins/result-download.ts';
import { videoOptions } from '../../plugins/video-options.ts';
import { VideoProviderError } from '../../plugins/video-provider-error.ts';
import type { ValidVideoRequest } from '../../plugins/video-validation.ts';
import { runVideoOperation, videoName } from '../../plugins/video.ts';
import { storageFailure } from '../dispatch.ts';
import type { JobTask } from '../job-kinds.ts';
import type { VideoResult } from './generate-video.ts';

const FOLLOW_MS = 2 * 60 * 60_000;
const [FIRST_PAUSE_MS, LONGEST_PAUSE_MS] = [2_000, 60_000];

/** Whether the provider said no, so that there is nothing to pay. A timeout says nothing about that. */
function isRefusal(error: unknown): boolean {
  return error instanceof VideoProviderError && error.status < 500 && error.status !== 408;
}

/** Whether asking for an accepted task again may help. What else is thrown is about the video itself. */
function mayPass(error: unknown): boolean {
  if (error instanceof ResultDownloadError) return error.retryable;
  const { name, message, status } = error as Error & { status?: number };
  return error instanceof VideoProviderError || (status !== undefined && status >= 500) // The client of Fal has its own errors.
    || ['TypeError', 'TimeoutError', 'AbortError', 'SyntaxError'].includes(name) // Of fetch, and of answers that are not JSON.
    || storageFailure(error) === 'storage_full' || /timed out/i.test(message);
}

export const generateVideoTask: JobTask<ValidVideoRequest, VideoResult> = async (request, context) => {
  let taskId = context.paid?.taskId;
  const run = async () => {
    const result = await runVideoOperation(
      '', videoName(request), request, { ...videoOptions, sendOnce: true },
      async () => undefined, // The task gives the address of the video again.
      async (_provider, accepted) => {
        taskId = accepted;
        await context.paidRequestAccepted(accepted);
        context.update({ phase: 'generating' });
      },
      taskId,
    );
    return { file: basename([result].flat()[0]!.path) };
  };
  if (!taskId) {
    await context.beforePaidRequest(request.model);
    context.update({ phase: 'sending' });
  }
  const giveUpAt = Date.now() + FOLLOW_MS;
  for (let pause = FIRST_PAUSE_MS; ; pause = Math.min(pause * 2, LONGEST_PAUSE_MS)) {
    try {
      return await run();
    } catch (error) {
      const { message } = error as Error;
      if (!taskId) {
        throw isRefusal(error) ? Object.assign(new Error(`The provider refused the request: ${message}`), { code: 'provider_refused' }) : error;
      }
      if (!mayPass(error) || Date.now() > giveUpAt) {
        throw new Error(`The provider accepted the request as task ${taskId}, but there is no video: ${message}`);
      }
      console.error('Could not get the video yet. Trying again:', error);
      context.update({ phase: 'generating' });
      await delay(pause);
    }
  }
};
