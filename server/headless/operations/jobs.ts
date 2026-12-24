// Starting, following and cancelling exports. The work itself is in ../jobs.ts.
import { MAX_VIDEO_BITRATE_BPS, MIN_VIDEO_BITRATE_BPS } from '../../../src/export/bitrate.ts';
import { EXPORT_FPS_OPTIONS, EXPORT_MEDIA, EXPORT_RESOLUTIONS } from '../../plugins/export-plan.ts';
import { defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { cancelJob, type ExportArguments, getJob, type Job, JOB_STATUSES, listJobs, startExport } from '../jobs.ts';
import { EXPECTED_REVISION, PAGE, page, type PageArguments, PROJECT_ID, recordId } from '../schema.ts';

interface OneJob {
  readonly projectId: string;
  readonly jobId: string;
}

const JOB_ID = recordId('Job id from start_export or list_jobs.');

function jobView({ request: _request, ...job }: Job): JsonObject {
  return job;
}

export const jobOperations: readonly Operation[] = [
  defineOperation<ExportArguments & { readonly requestId?: string }>({
    name: 'start_export',
    description: 'Export a timeline as it is now to a video or audio file. Returns a job at once: follow it with get_job, then download its artifact. Later edits do not change a running export.',
    scope: 'export',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        expectedRevision: {
          ...EXPECTED_REVISION,
          description: 'Export only this revision; fails with stale_revision when the project has moved on. Default: the current one.',
        },
        timelineId: { type: 'string', minLength: 1, maxLength: 200, description: 'Timeline to export. Default: the active one.' },
        format: { enum: ['video', 'audio'], description: 'Default video.' },
        codec: { enum: Object.keys(EXPORT_MEDIA), description: 'h264 (default), vp8 or prores for video; mp3 (default) or wav for audio.' },
        name: { type: 'string', minLength: 1, maxLength: 200, description: 'File name of the result; its extension follows the codec. Default "export".' },
        resolution: { enum: Object.keys(EXPORT_RESOLUTIONS), description: 'Video only: about this many lines on the shorter side; the exact size keeps the aspect ratio. Default: the size of the timeline.' },
        fps: { enum: EXPORT_FPS_OPTIONS, description: 'Video only. Default: the frame rate of the timeline.' },
        startFrame: { type: 'integer', minimum: 0, description: 'First timeline frame to export. Default 0.' },
        endFrameExclusive: { type: 'integer', minimum: 1, description: 'Timeline frame to stop before. Default: the end.' },
        videoBitrate: {
          type: 'integer',
          minimum: MIN_VIDEO_BITRATE_BPS,
          maximum: MAX_VIDEO_BITRATE_BPS,
          description: 'Bits per second, for h264 and vp8. Default: chosen from size and frame rate.',
        },
        requestId: {
          type: 'string',
          pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
          description: 'A new lowercase UUID that becomes the job id. Sending the same request again returns the same job, so it is safe after a lost reply. To repeat a failed export, use another one.',
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ requestId, ...request }, { principal }) {
      return { job: jobView(await startExport(request, principal, requestId)) };
    },
  }),
  defineOperation<OneJob & { readonly waitSeconds?: number }>({
    name: 'get_job',
    description: 'Read the status and progress of an export. When it is completed, artifactId names the file; when it failed, error says why.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        jobId: JOB_ID,
        waitSeconds: { type: 'integer', minimum: 0, maximum: 55, description: 'Answer when the job is finished or after this many seconds. Default 0: at once.' },
      },
      required: ['projectId', 'jobId'],
      additionalProperties: false,
    },
    async run({ projectId, jobId, waitSeconds = 0 }, { signal }) {
      return { job: jobView(await getJob(projectId, jobId, waitSeconds * 1000, signal)) };
    },
  }),
  defineOperation<{ readonly projectId: string; readonly status?: Job['status'] } & PageArguments>({
    name: 'list_jobs',
    description: 'List the exports of a project, newest first. Only the newest 200 finished ones are kept; artifacts stay.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        status: { enum: JOB_STATUSES, description: 'Only jobs with this status.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, status, ...range }) {
      const jobs = (await listJobs(projectId)).filter((job) => status === undefined || job.status === status);
      const { entries, nextOffset } = page(jobs, range);
      return { projectId, jobs: entries.map(jobView), nextOffset };
    },
  }),
  defineOperation<OneJob>({
    name: 'cancel_job',
    description: 'Stop an export that is queued or running and wait until it has stopped. A finished job is returned unchanged.',
    scope: 'export',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, jobId: JOB_ID },
      required: ['projectId', 'jobId'],
      additionalProperties: false,
    },
    async run({ projectId, jobId }) {
      return { job: jobView(await cancelJob(projectId, jobId)) };
    },
  }),
];
