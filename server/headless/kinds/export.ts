// Exports: a timeline as it is now, rendered to a file that clients download.
import { join } from 'node:path';
import { exportFailureFrom } from '../../../src/export/exportFailure.ts';
import { clientErrorMessage } from '../../error-scrub.ts';
import { uploadDir } from '../../media-dir.ts';
import { EXPORT_MEDIA, type ExportRequest, ExportRequestError } from '../../plugins/export-plan.ts';
import { cleanupStaleExportFiles, retainUnresolvedExportRecovery } from '../../plugins/export-runtime.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import { runtimeProfile } from '../../runtime-profile.ts';
import { artifactStore, storeArtifact } from '../artifacts.ts';
import { ApiError } from '../contract.ts';
import type { JobKind } from '../job-kinds.ts';
import { DEFAULT_LIMITS } from '../job-limits.ts';
import type { JobError, TaskError } from '../job-record.ts';
import { requireProject, requireRevision } from '../transaction.ts';

type ExportSettings = Pick<
  ExportRequest,
  'format' | 'codec' | 'name' | 'resolution' | 'fps' | 'startFrame' | 'endFrameExclusive' | 'videoBitrate'
>;

export type ExportArguments = ExportSettings & {
  readonly projectId: string;
  readonly expectedRevision?: string;
  readonly timelineId?: string;
};

export type ExportInput = ExportSettings & Required<Pick<ExportRequest, 'project' | 'timelineId'>>;

type Codec = keyof typeof EXPORT_MEDIA;
export type ExportResult = { readonly codec: Codec };

export const outputFile = (folder: string, codec: Codec) => join(folder, `output.${EXPORT_MEDIA[codec].ext}`);

/** One line without host paths. The scrubber alone misses folders with unusual names. */
function publicMessage(error: { readonly message: string }): string {
  let { message } = error;
  for (const directory of [uploadDir(), runtimeProfile().rootDir]) {
    message = message.replaceAll(directory, '…');
  }
  return clientErrorMessage(message.split('\n', 1)[0]).slice(0, 500);
}

const MEDIA_MISSING = 'Media on this timeline is missing or cannot be read. Import or replace it, then export again.';

export function exportRefusal(error: unknown): ApiError {
  // The exporter says RangeError when the frames do not fit the timeline.
  if (error instanceof ExportRequestError || error instanceof RangeError) {
    return new ApiError('invalid_request', publicMessage(error));
  }
  const failure = exportFailureFrom(error);
  if (failure?.code === 'insufficient_disk_space') return new ApiError('storage_full', failure.message);
  if (failure?.code === 'export_media_preflight_failed') {
    return new ApiError('export_rejected', MEDIA_MISSING, {
      issues: (failure.mediaIssues ?? []).slice(0, 50).map(({ message: _message, source: _source, ...where }) => where),
    });
  }
  // The exporter words this one in Chinese and suggests the browser.
  if (failure?.code === 'export_resolution_unsupported') {
    return new ApiError(
      'export_rejected',
      'This canvas cannot be scaled exactly to that resolution. Choose another one, or leave it out to keep the canvas size.',
    );
  }
  return new ApiError('export_rejected', publicMessage(error instanceof Error ? error : { message: String(error) }));
}

function failure(error: TaskError): JobError {
  const known = exportFailureFrom(error);
  if (!known) return { code: 'export_failed', message: publicMessage(error), retryable: true };
  const { code, retryable } = known;
  if (code === 'export_media_preflight_failed') return { code, message: MEDIA_MISSING, retryable };
  return {
    code,
    message: code === 'export_out_of_memory'
      ? 'The service ran out of memory while exporting. Export a shorter range or a lower resolution.'
      : publicMessage(known),
    retryable,
  };
}

export const exportKind: JobKind<ExportArguments, ExportInput, ExportResult> = {
  name: 'export',
  scope: 'export',
  lane: 'render',
  // A single frame may take ten minutes, and is tried again.
  limits: { ...DEFAULT_LIMITS, phaseStallMs: { rendering: 25 * 60_000 } },

  async accept({ projectId, expectedRevision, timelineId, ...settings }, signal) {
    const { doc, revision } = expectedRevision === undefined
      ? await requireProject(projectId)
      : await requireRevision(projectId, expectedRevision);
    const timeline = doc.timelines.find(({ id }) => id === (timelineId ?? doc.activeTimelineId));
    if (!timeline) throw new ApiError('not_found', `No timeline ${timelineId ?? ''} in this project.`);
    if (!timeline.items.length) throw new ApiError('export_rejected', 'This timeline is empty. Add a clip before exporting it.');
    const input = { ...settings, project: doc, timelineId: timeline.id };
    const { plan, materializedPaths } = await acceptExportSubmission({ ...input, state: timeline }, { signal })
      .catch((error: unknown) => { throw exportRefusal(error); });
    return {
      // With local copies of remote media, so that every attempt shows the same.
      input: { ...input, project: plan.project },
      revision,
      details: { timelineId: timeline.id, format: plan.format, name: plan.filename, totalFrames: plan.totalFrames },
      leftovers: materializedPaths,
    };
  },

  async prepare({ interruptions }) {
    // Every browser tab takes memory, and that may be what ended the attempt before.
    const env: NodeJS.ProcessEnv = interruptions ? { OPENCHATCUT_RENDER_CONCURRENCY: '1' } : {};
    if (!process.env.CC_REMOTION_BUNDLE) {
      // Here, because each worker would have to build its own.
      // @ts-expect-error — plain .mjs render pipeline has no .d.ts
      const { getServeUrl, setUploadsDirProvider } = await import('../../../remotion/serve-bundle.mjs');
      setUploadsDirProvider(uploadDir);
      env.CC_REMOTION_BUNDLE = await getServeUrl();
    }
    return env;
  },

  task: async () => (await import('./export-task.ts')).exportTask,

  async committed({ projectId, id }) {
    const artifact = (await artifactStore.list(projectId)).find(({ jobId }) => jobId === id);
    return artifact && { status: 'completed', artifactId: artifact.id };
  },

  async commit({ projectId, id: jobId, revision, name }, { codec }, folder) {
    try {
      const { id } = await storeArtifact({
        projectId, jobId, revision, name: name!, sourcePath: outputFile(folder, codec), media: EXPORT_MEDIA[codec],
      });
      return { status: 'completed', artifactId: id };
    } catch (error) {
      console.error(`[headless] could not keep the result of export ${jobId}:`, error);
      return {
        status: 'failed',
        error: { code: 'artifact_not_stored', message: 'The export finished, but its file could not be stored.', retryable: true },
      };
    }
  },

  failure,
};

/** Remove renders that the editor's own exports left among the uploads. Not a reason to stop anything. */
export async function removeStaleRenders(): Promise<void> {
  const failed = (error: unknown) => console.error('[headless] could not remove an unfinished render:', error);
  await cleanupStaleExportFiles(uploadDir(), {
    shouldRetain: retainUnresolvedExportRecovery,
    onError: (_path, error) => failed(error),
  }).catch(failed);
}
