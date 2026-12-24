// Videos that a provider makes from a text and that cost money. Only an approved action starts this
// job, see ../actions/video.ts. The result waits as an upload until somebody imports it.
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getKey, type KeyName } from '../../keystore.ts';
import { validateMinimaxVideoMode } from '../../plugins/minimax-video.ts';
import { videoOptions, type VideoOptions } from '../../plugins/video-options.ts';
import { validateVideoRequest, type ValidVideoRequest, type VideoRequest } from '../../plugins/video-validation.ts';
import { runtimeProfile } from '../../runtime-profile.ts';
import { downloadName } from '../artifacts.ts';
import { ApiError } from '../contract.ts';
import { storageFailure } from '../dispatch.ts';
import type { JobKind } from '../job-kinds.ts';
import { DEFAULT_LIMITS, freeBytes } from '../job-limits.ts';
import { attemptFolder, type Outcome } from '../job-record.ts';
import { requireProject } from '../transaction.ts';
import { keepUpload, type Upload, uploads } from '../uploads.ts';
import { publicMessage } from './export.ts';

type Provider = ValidVideoRequest['model'];
export type VideoInput = Required<Pick<VideoRequest, 'model' | 'prompt' | 'durationSeconds'>>
  & Pick<VideoRequest, 'falModel' | 'name' | 'ratio' | 'resolution' | 'generateAudio'>;
/** `file` is the name of the video in the folder of the attempt. */
export type VideoResult = { readonly file: string };

type VideoJobRequest = VideoInput & {
  readonly projectId: string;
  /** The model that was approved. A restart may bring other settings before the job is done. */
  readonly providerModel: string;
};

/** The settings of each provider: key, address and model. That of fal is part of the request. */
const SETTINGS: Record<Provider, { readonly names: readonly [KeyName, KeyName?, KeyName?]; readonly model?: keyof VideoOptions }> = {
  seedance2: { names: ['SEEDANCE_API_KEY', 'SEEDANCE_BASE_URL', 'SEEDANCE_VIDEO_MODEL'], model: 'seedanceModel' },
  byteplus: { names: ['BYTEPLUS_API_KEY', 'BYTEPLUS_BASE_URL', 'BYTEPLUS_VIDEO_MODEL'], model: 'byteplusModel' },
  kling: { names: ['KLING_API_KEY', 'KLING_BASE_URL', 'KLING_VIDEO_MODEL'], model: 'klingModel' },
  hailuo: { names: ['MINIMAX_API_KEY', 'MINIMAX_BASE_URL', 'MINIMAX_VIDEO_MODEL'], model: 'minimaxModel' },
  'grok-imagine-video': { names: ['LLM_XAI_API_KEY', 'LLM_XAI_BASE_URL', 'XAI_VIDEO_MODEL'], model: 'xaiVideoModel' },
  ofox: { names: ['LLM_OFOX_API_KEY', 'LLM_OFOX_BASE_URL', 'OFOX_VIDEO_MODEL'], model: 'ofoxVideoModel' },
  'agnes-video': { names: ['AGNES_VIDEO_API_KEY', 'AGNES_VIDEO_BASE_URL', 'AGNES_VIDEO_MODEL'], model: 'agnesVideoModel' },
  'gemini-omni': { names: ['GEMINI_API_KEY', 'GEMINI_BASE_URL', 'GEMINI_OMNI_VIDEO_MODEL'], model: 'geminiOmniVideoModel' },
  fal: { names: ['FAL_KEY'] },
};

export function configuredProviders(): Provider[] {
  return (Object.keys(SETTINGS) as Provider[]).filter((provider) => getKey(SETTINGS[provider].names[0]));
}

/** What exactly would be sent, and to which model of the provider. Throws an ApiError if that provider cannot do it. */
export function resolveVideo(input: VideoInput): { readonly request: ValidVideoRequest; readonly providerModel: string } {
  if (!configuredProviders().includes(input.model)) {
    throw new ApiError('invalid_request', `The service has no key for the video provider ${input.model}. It has one for: ${configuredProviders().join(', ')}.`);
  }
  try {
    const falModel = input.model === 'fal' ? input.falModel ?? (getKey('FAL_VIDEO_MODEL').trim() || undefined) : input.falModel;
    const request = validateVideoRequest({ ...input, falModel });
    if (request.model === 'hailuo') validateMinimaxVideoMode(request, videoOptions.minimaxModel);
    const { model } = SETTINGS[request.model];
    return { request, providerModel: model ? String(videoOptions[model]) : falModel! };
  } catch (error) {
    throw new ApiError('invalid_request', publicMessage(error as Error));
  }
}

const finished = ({ id, fileName, sizeBytes }: Upload): Outcome => (
  { status: 'completed', output: { uploadId: id, fileName, sizeBytes } }
);

const RETRY_MS = 10_000;

export const generateVideoKind: JobKind<VideoJobRequest, ValidVideoRequest, VideoResult> = {
  name: 'generate_video',
  scope: 'review', // Nobody else could start it.
  lane: 'provider',
  // The money is spent by the time the disk is full: the task then waits for space.
  limits: { ...DEFAULT_LIMITS, freeDiskBytes: 0 },

  async accept({ projectId, providerModel: _approved, ...input }) {
    const { revision } = await requireProject(projectId);
    const { request } = resolveVideo(input);
    if (await freeBytes(runtimeProfile().rootDir) < DEFAULT_LIMITS.freeDiskBytes) {
      throw new ApiError('storage_full', 'The server does not have enough free disk space for a video.');
    }
    return { input: request, revision, details: { name: downloadName(input.name ?? input.prompt.slice(0, 60), 'mp4') }, leftovers: [] };
  },

  async prepare(job) {
    const { model, providerModel } = job.request as unknown as VideoJobRequest;
    const { names: [key, address, modelName] } = SETTINGS[model];
    return {
      [key]: getKey(key),
      ...(address && { [address]: getKey(address) }),
      ...(modelName && { [modelName]: providerModel }),
      PROXY_URL: getKey('PROXY_URL'),
      // Where the shared code of the providers stores the video.
      MEDIA_DIR: attemptFolder(job),
    };
  },

  task: async () => (await import('./generate-video-task.ts')).generateVideoTask,

  async committed({ projectId, id }) {
    const upload = await uploads.read(projectId, id);
    return upload ? finished(upload) : undefined;
  },

  async commit({ projectId, id, name, createdBy }, { file }, folder, signal) {
    for (;;) {
      signal.throwIfAborted();
      try {
        return finished(await keepUpload({ id, projectId, fileName: name!, sourcePath: join(folder, file), createdBy }));
      } catch (error) {
        if (storageFailure(error) !== 'storage_full') throw error;
        console.error(`[headless] no space to store the video of job ${id}. Trying again:`, error);
        await delay(RETRY_MS, undefined, { signal }).catch(() => undefined);
      }
    }
  },

  failure(error) {
    const code = ['provider_refused', 'paid_request_refused'].find((known) => known === error.code) ?? 'video_failed';
    return { code, message: publicMessage(error), retryable: code === 'paid_request_refused' };
  },
};
