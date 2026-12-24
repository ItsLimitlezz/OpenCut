// The external action "generate_video". The work is a job with the id of the action, which keeps what
// became of the paid request on disk: see ../kinds/generate-video.ts.
import { setTimeout as delay } from 'node:timers/promises';
import { type ActionEstimate, type ExternalAction, findAction, registerExternalAction, SubmissionRefused } from '../agent-actions.ts';
import { ApiError, OPERATOR } from '../contract.ts';
import { toApiError } from '../dispatch.ts';
import { isFinished, type Job } from '../job-record.ts';
import { getJob, startJob } from '../jobs.ts';
import { configuredProviders, resolveVideo, type VideoInput } from '../kinds/generate-video.ts';

const LOOK_MS = 250;

/** Whether the provider may have the request although nobody has its task. */
function isLost({ status, error, paid }: Job): boolean {
  return status === 'cancelled' ? paid?.state === 'submitting'
    : ['submission_unknown', 'restored_before_payment'].includes(error?.code ?? '');
}

async function jobWhen(isSettled: (job: Job) => boolean, projectId: string, id: string, signal: AbortSignal): Promise<Job> {
  for (;;) {
    signal.throwIfAborted();
    const job = await getJob(projectId, id, 0, signal);
    if (isFinished(job) || isSettled(job)) return job;
    await delay(LOOK_MS, undefined, { signal });
  }
}

function estimate(input: VideoInput): ActionEstimate {
  const { request, providerModel } = resolveVideo(input);
  return {
    costUsd: null,
    note: `One video of ${request.durationSeconds} seconds in ${request.resolution ?? 'the default resolution'} from ${request.model}, model ${providerModel}. `
      + 'The price is not known: the service has no price list, and the provider does not name a price beforehand. Look it up there before you approve this.',
  };
}

function generateVideo(): ExternalAction<VideoInput> {
  const providers = configuredProviders();
  return {
    name: 'generate_video',
    description: 'Have a provider make a video from a text. It costs money, so somebody has to approve it first. '
      + 'It takes minutes: follow the job with get_job. When that is completed, its output has an uploadId, with which import_upload adds the video to the media pool.',
    effect: 'paid',
    inputSchema: {
      type: 'object',
      properties: {
        model: { enum: providers, description: 'Provider. Each accepts only some durations, ratios and resolutions, and says so when they do not fit.' },
        prompt: { type: 'string', pattern: '\\S', maxLength: 4000, description: 'What the video shows.' },
        durationSeconds: { type: 'integer', minimum: 1, maximum: 30 },
        ratio: { type: 'string', pattern: '^\\d{1,2}:\\d{1,2}$', description: 'Default 16:9. hailuo takes none.' },
        resolution: { enum: ['360p', '480p', '720p', '1080p', '4k'], description: 'Default: that of the provider.' },
        generateAudio: { type: 'boolean', description: 'Only for seedance2, byteplus, ofox and some models of fal.' },
        name: { type: 'string', pattern: '\\S', maxLength: 200, description: 'File name of the result. Default: the beginning of the prompt.' },
        ...(providers.includes('fal') ? { falModel: { type: 'string', maxLength: 100, description: 'Model at fal. Default: FAL_VIDEO_MODEL of the service.' } } : {}),
      },
      required: ['model', 'prompt', 'durationSeconds'],
      additionalProperties: false,
    },

    estimate,

    async submit(input, { submissionId, projectId, signal }) {
      const { decidedBy, estimate: approved } = (await findAction(projectId, submissionId))!;
      try {
        // The settings name the model, and may have changed while the request waited for its approval.
        if (estimate(input).note !== approved.note) {
          throw new ApiError('conflict', 'The settings for this provider have changed since the request, so it was not sent. Request the video again.');
        }
        const { providerModel } = resolveVideo(input);
        await startJob('generate_video', { ...input, projectId, providerModel }, { ...OPERATOR, ...decidedBy }, submissionId);
      } catch (error) {
        throw new SubmissionRefused(toApiError(error, `action ${submissionId}`).message); // There is no job, so nothing was sent.
      }
      const job = await jobWhen(({ paid }) => paid?.state === 'accepted', projectId, submissionId, signal);
      if (isLost(job)) throw new Error(job.error?.message ?? 'cancelled while the request was sent');
      if (!job.paid || job.error?.code === 'provider_refused') {
        throw new SubmissionRefused(job.error?.message ?? 'The job was cancelled before the request was sent.');
      }
      return { jobId: submissionId };
    },

    // A job that is still waiting will send the request itself, so it can be followed as well.
    async lookup({ submissionId, projectId, signal }) {
      try {
        const job = await jobWhen(({ paid }) => paid?.state !== 'submitting', projectId, submissionId, signal);
        return isLost(job) ? undefined : submissionId;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'not_found') return undefined;
        throw error;
      }
    },
  };
}

/** Call when the settings are loaded and before the service starts. Without a key for a provider there is no such action. */
export function registerVideoAction(): void {
  if (configuredProviders().length) registerExternalAction(generateVideo());
}
