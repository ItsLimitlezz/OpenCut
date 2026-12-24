// Starting transcriptions. They are followed and cancelled like every job, see jobs.ts.
import { ApiError, defineOperation, type Operation } from '../contract.ts';
import { jobView } from '../job-record.ts';
import { listJobs, startJob } from '../jobs.ts';
import type { TranscribeArguments } from '../kinds/transcribe.ts';
import { withLock } from '../lock.ts';
import { PROJECT_ID, REQUEST_ID } from '../schema.ts';

export const transcriptionOperations: readonly Operation[] = [
  defineOperation<TranscribeArguments & { readonly requestId?: string }>({
    name: 'start_transcription',
    description: 'Recognise the speech in an audio or video asset and store its words with the asset. '
      + 'Returns a job at once: follow it with get_job. It takes minutes, and the project may be edited meanwhile. '
      + 'When the job is completed, output says how many words there are, and the project has a new revision. '
      + 'A clip gets the words with the step transcribe_track of apply_edit; a clip that is placed afterwards has them already, and an audio clip then starts at its first word. '
      + 'Whisper usually leaves out "um" and "uh", so clean_script cannot find those. '
      + 'After an interruption the job goes on by itself.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        assetId: { type: 'string', minLength: 1, maxLength: 200, description: 'Audio or video asset, from list_assets.' },
        language: {
          type: 'string',
          pattern: '^(?:auto|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$',
          description: 'Spoken language as a code such as en, pt-BR or zh. Default auto: it is detected. Name it if the recording is short or mixes languages.',
        },
        replace: { type: 'boolean', description: 'Recognise the speech again although the asset has a transcript. Clips that already have words keep them. Default false: refuse.' },
        requestId: REQUEST_ID,
      },
      required: ['projectId', 'assetId'],
      additionalProperties: false,
    },
    async run({ requestId, ...request }, { principal }) {
      const { projectId, assetId } = request;
      // A job is listed only once it is accepted. Without turns, two requests at once would both start one.
      return withLock(`transcribe:${projectId}:${assetId}`, async () => {
        const jobs = await listJobs(projectId);
        const running = jobs.find((job) => (
          job.kind === 'transcribe' && job.assetId === assetId && ['queued', 'running'].includes(job.status)
        ));
        if (running && !jobs.some(({ id }) => id === requestId)) {
          throw new ApiError('conflict', `Job ${running.id} already transcribes this asset. Follow it with get_job, or cancel it first.`, { jobId: running.id });
        }
        return { job: jobView(await startJob('transcribe', request, principal, requestId)) };
      });
    },
  }),
];
