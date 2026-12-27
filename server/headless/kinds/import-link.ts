// Imports from a link: a media file, or the video on a page such as YouTube, which yt-dlp downloads. They
// run as jobs because they take minutes. The project may be edited meanwhile; the new asset joins it at the end.
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isLinkProblem, LINK_PROBLEMS, type LinkQuality } from '../../../shared/link-import.ts';
import type { DirectoryImportedFile } from '../../../shared/directory-import.ts';
import { projectReduce } from '../../../src/editor/reducerProject.ts';
import type { MediaAsset, ProjectDoc } from '../../../src/editor/types.ts';
import { directoryFileToAsset } from '../../../src/media/directoryImportAsset.ts';
import { maxUploadBytes } from '../../plugins/upload-route-http.ts';
import { ApiError } from '../contract.ts';
import { storageFailure } from '../dispatch.ts';
import type { JobKind } from '../job-kinds.ts';
import { DEFAULT_LIMITS } from '../job-limits.ts';
import { committedEdit, editKey, type JobError, type Outcome, type TaskError } from '../job-record.ts';
import { addFile } from '../media-import.ts';
import { replaceDocument, requireProject } from '../transaction.ts';
import { publicMessage } from './export.ts';

export interface ImportLinkArguments {
  readonly projectId: string;
  readonly url: string;
  readonly quality?: LinkQuality;
}
export interface ImportLinkInput extends Required<Pick<ImportLinkArguments, 'url' | 'quality'>> {
  readonly maxBytes: number;
}
export interface ImportLinkResult {
  /** Name of the file in the folder of the attempt. */
  readonly file: string;
  readonly sha256: string;
  /** For people: the title of the video, or the name of the file. */
  readonly name: string;
  readonly filename: string;
  /** The page that the video came from. */
  readonly sourcePage?: string;
}

/** Up to this size sites have the format that needs no conversion. */
const DEFAULT_QUALITY: LinkQuality = '1080p';
/** How long to wait before the next try when somebody else is editing the project. */
const RETRY_MS = 1_000;

/** What another try later may solve. The rest is about the video or the request. */
const TEMPORARY = ['robot_check', 'outdated', 'timeout', 'unreachable', 'upstream_unreachable', 'tool_missing', 'failed'];

function failure(error: TaskError): JobError {
  const code = typeof error.code === 'string' ? error.code : '';
  if (code === 'disk_full' || storageFailure(error) === 'storage_full') {
    return { code: 'storage_full', message: 'The server ran out of disk space. Free some, then start the import again.', retryable: true };
  }
  const known = isLinkProblem(code) || code.startsWith('upstream_') || code === 'invalid_link';
  return {
    code: known ? code : 'link_import_failed',
    message: isLinkProblem(code) ? LINK_PROBLEMS[code] : publicMessage(error),
    retryable: !known || TEMPORARY.includes(code),
  };
}

const isInTheWay = (error: unknown) => storageFailure(error) === 'project_busy'
  || (error instanceof ApiError && (error.code === 'stale_revision' || error.code === 'project_busy'));

const outcomeOf = ({ id, name, kind, sourcePage }: MediaAsset, more: { duplicate?: true } = {}): Outcome => (
  { status: 'completed', output: { assetId: id, name, kind, ...(sourcePage ? { sourcePage } : {}), ...more } }
);
const twinIn = (doc: ProjectDoc, sha256: string) => doc.assets.find(({ sourceContentHash }) => sourceContentHash === sha256);

export const importLinkKind: JobKind<ImportLinkArguments, ImportLinkInput, ImportLinkResult> = {
  name: 'import_link',
  scope: 'import',
  lane: 'provider',
  limits: DEFAULT_LIMITS,

  async accept({ projectId, url, quality = DEFAULT_QUALITY }) {
    const { revision } = await requireProject(projectId);
    return { input: { url, quality, maxBytes: maxUploadBytes() }, revision, details: {}, leftovers: [] };
  },

  task: async () => (await import('./import-link-task.ts')).importLinkTask,

  committed: committedEdit,

  async commit(job, { file, sha256, name, filename, sourcePage }, folder, signal) {
    const { projectId } = job;
    const before = twinIn((await requireProject(projectId)).doc, sha256);
    if (before) return outcomeOf(before, { duplicate: true });
    try {
      return await addFile({ projectId, path: join(folder, file), root: folder, sha256 }, signal, async ({ src, contentHash, metadata }) => {
        for (;;) {
          signal.throwIfAborted();
          try {
            const { doc, revision } = await requireProject(projectId);
            const twin = twinIn(doc, sha256);
            if (twin) return outcomeOf(twin, { duplicate: true });
            const stored = { ...metadata, src, contentHash, name: filename, importId: job.id } as unknown as DirectoryImportedFile;
            const fps = doc.timelines.find(({ id }) => id === doc.activeTimelineId)?.fps ?? 30;
            const asset: MediaAsset = { ...await directoryFileToAsset(stored, fps), name, ...(sourcePage ? { sourcePage } : {}) };
            const outcome = outcomeOf(asset);
            await replaceDocument({
              projectId, expectedRevision: revision, doc: projectReduce(doc, { type: 'addAsset', asset, durationFps: fps }), alongside: { [editKey(job)]: outcome },
            });
            return outcome;
          } catch (error) {
            if (!isInTheWay(error)) throw error;
            await delay(RETRY_MS, undefined, { signal }).catch(() => undefined);
          }
        }
      });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ApiError && error.code === 'import_failed') {
        return { status: 'failed', error: { code: 'not_media', message: error.message, retryable: false } };
      }
      throw error;
    }
  },

  failure,
};
