// Exports: a timeline as it is now, made into a file that clients download. Films and sound are rendered by
// export-task.ts; for the other formats see export-package.ts.
import { join } from 'node:path';
import { exportFailureFrom } from '../../../src/export/exportFailure.ts';
import { uploadDir } from '../../media-dir.ts';
import { EXPORT_MEDIA, type ExportRequest, ExportRequestError } from '../../plugins/export-plan.ts';
import { cleanupStaleExportFiles, retainUnresolvedExportRecovery } from '../../plugins/export-runtime.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import { runtimeProfile } from '../../runtime-profile.ts';
import { artifactStore, storeArtifact } from '../artifacts.ts';
import { ApiError, type JsonObject } from '../contract.ts';
import type { JobKind } from '../job-kinds.ts';
import { DEFAULT_LIMITS } from '../job-limits.ts';
import { type JobError, type Outcome, readResult, type TaskError } from '../job-record.ts';
import { hideHostPaths, redactSecrets } from '../redact.ts';
import { requireProject, requireRevision } from '../transaction.ts';
import type { ExportCheck } from './export-check.ts';
import { acceptPackage, assertPackageSettings, PACKAGE_FORMATS, type PackageFormat, type PackageInput, type PackageSettings } from './export-package.ts';

type RenderSettings = Pick<
  ExportRequest,
  'codec' | 'name' | 'resolution' | 'fps' | 'startFrame' | 'endFrameExclusive' | 'videoBitrate'
> & {
  /** Of a video: look at the finished file and keep what was found beside it. */
  readonly check?: boolean;
};

export type ExportArguments = RenderSettings & Omit<PackageSettings, 'codec' | 'name'> & {
  readonly format?: 'video' | 'audio' | PackageFormat;
  readonly projectId: string;
  readonly expectedRevision?: string;
  readonly timelineId?: string;
};

export type RenderInput = RenderSettings & { readonly format?: 'video' | 'audio' }
  & Required<Pick<ExportRequest, 'project' | 'timelineId'>>;
export type ExportInput = RenderInput | PackageInput;

const FILES = { ...EXPORT_MEDIA, zip: { ext: 'zip', mime: 'application/zip' } } as const;
type FileKind = keyof typeof FILES;
export type ExportResult = {
  /** What outputFile() is. */
  readonly codec: FileKind;
  /** Set when the task looked at the file, see checkFile(). */
  readonly check?: ExportCheck['status'];
  /** For clients, for example what is missing in it. */
  readonly output?: JsonObject;
};

export const outputFile = (folder: string, codec: FileKind) => join(folder, `output.${FILES[codec].ext}`);
export const checkFile = (folder: string) => join(folder, 'check.json');

export const isPackage = (format: string | undefined): format is PackageFormat => PACKAGE_FORMATS.includes(format as PackageFormat);

/** One line without host paths and secrets. */
export function publicMessage({ message }: { readonly message: string }): string {
  return hideHostPaths(redactSecrets(message.split('\n', 1)[0]!)).slice(0, 500);
}

const MEDIA_MISSING = 'Some media is missing or cannot be read. Import or replace it, then try again.';

export function exportRefusal(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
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

function completed(artifactId: string, result?: ExportResult): Outcome {
  return { status: 'completed', artifactId, ...(result?.output ? { output: result.output } : {}) };
}

export const exportKind: JobKind<ExportArguments, ExportInput, ExportResult> = {
  name: 'export',
  scope: 'export',
  lane: 'render',
  // A single frame may take ten minutes, and is tried again.
  limits: { ...DEFAULT_LIMITS, phaseStallMs: { rendering: 25 * 60_000 } },

  async accept({ projectId, expectedRevision, timelineId, format, ...settings }, signal) {
    assertPackageSettings(format, settings);
    if (settings.check && format === 'audio') throw new ApiError('invalid_request', 'check applies to video exports only');
    const { doc, revision } = expectedRevision === undefined
      ? await requireProject(projectId)
      : await requireRevision(projectId, expectedRevision);
    const timeline = doc.timelines.find(({ id }) => id === (timelineId ?? doc.activeTimelineId));
    if (!timeline) throw new ApiError('not_found', `No timeline ${timelineId ?? ''} in this project.`);
    // One of the media pool needs no timeline.
    if (!timeline.items.length && settings.assetId === undefined) throw new ApiError('export_rejected', 'This timeline is empty. Add a clip before exporting it.');
    if (isPackage(format)) {
      const { input, name, totalFrames, leftovers } = await acceptPackage(format, doc, timeline, settings, signal)
        .catch((error: unknown) => { throw exportRefusal(error); });
      return { input, revision, details: { timelineId: timeline.id, format, name, totalFrames }, leftovers };
    }
    const input = { ...settings, format, project: doc, timelineId: timeline.id };
    const { plan, materializedPaths } = await acceptExportSubmission({ ...input, state: timeline }, { signal, outputDirectory: runtimeProfile().rootDir })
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

  async committed(job) {
    const { projectId, id } = job;
    const artifact = (await artifactStore.list(projectId)).find(({ jobId }) => jobId === id);
    if (!artifact) return undefined;
    // The worker may have more to say than the artifact.
    const end = await readResult(job);
    return completed(artifact.id, end && 'result' in end ? end.result as unknown as ExportResult : undefined);
  },

  async commit({ projectId, id: jobId, revision, name }, result, folder) {
    const { codec, check } = result;
    try {
      const { id } = await storeArtifact({
        projectId, jobId, revision, name: name!, sourcePath: outputFile(folder, codec), media: FILES[codec],
        ...(check ? { check: { status: check, sourcePath: checkFile(folder) } } : {}),
      });
      return completed(id, result);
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
