// Files on the server: what may be imported, and importing it.
import { basename, join, relative, resolve } from 'node:path';
import type { DirectoryImportMediaKind } from '../../../shared/directory-import.ts';
import { LINK_QUALITIES, type LinkQuality } from '../../../shared/link-import.ts';
import { listLocalMedia } from '../../agent-local-media.ts';
import { authorizedRoots } from '../../local-path-import.ts';
import { ApiError, defineOperation, type Operation } from '../contract.ts';
import { jobView } from '../job-record.ts';
import { startJob } from '../jobs.ts';
import { importFiles, mediaPathError } from '../media-import.ts';
import { EXPECTED_REVISION, PAGE, page, PROJECT_ID, REQUEST_ID, type PageArguments } from '../schema.ts';

interface ImportArguments {
  readonly projectId: string;
  readonly expectedRevision?: string;
  readonly paths?: readonly string[];
  readonly url?: string;
  readonly quality?: LinkQuality;
  readonly requestId?: string;
}

const ABSOLUTE_PATH = '^/[^\\u0000]*$';

export const mediaOperations: readonly Operation[] = [
  defineOperation<PageArguments & {
    readonly path?: string;
    readonly query?: string;
    readonly kind?: DirectoryImportMediaKind;
    readonly recursive?: boolean;
  }>({
    name: 'list_media',
    description: 'List media files and folders on the server. Without a path it returns the approved media roots, the only places import_assets can read. '
      + '"incomplete" is true when a folder was too large, too deep or not readable, so that files may be missing from the list.',
    scope: 'import',
    access: 'open',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', pattern: ABSOLUTE_PATH, description: 'Absolute path of a folder in an approved media root.' },
        query: { type: 'string', description: 'Only entries whose path below the folder contains this text, in any letter case.' },
        kind: { enum: ['video', 'audio', 'image', 'gif', 'svg'], description: 'Only files of this kind.' },
        recursive: { type: 'boolean', description: 'Also look inside subfolders. Default false.' },
        ...PAGE,
      },
      additionalProperties: false,
    },
    async run({ path, ...search }) {
      if (path === undefined) {
        if (search.query !== undefined || search.kind || search.recursive) {
          throw new ApiError('invalid_request', 'query, kind and recursive need a path. Call list_media without them to see the approved roots.');
        }
        const roots = page(authorizedRoots().map((root) => resolve(root)), search);
        return {
          path: null,
          entries: roots.entries.map((root) => ({ path: root, name: basename(root), kind: 'directory' })),
          nextOffset: roots.nextOffset,
          incomplete: false,
        };
      }
      const listed = await listLocalMedia({ ...search, path }, authorizedRoots())
        .catch((error: unknown) => { throw mediaPathError(error); });
      const folder = resolve(path);
      return {
        path: folder,
        entries: listed.entries.map(({ path: file, name, kind, size, modifiedAt }) => ({
          // Below the folder as the client named it, not where a link leads.
          path: join(folder, relative(listed.path, file)),
          name,
          kind,
          ...(size === undefined ? {} : { sizeBytes: size }),
          ...(modifiedAt === undefined ? {} : { modifiedAt: Math.round(modifiedAt) }),
        })),
        nextOffset: listed.nextOffset,
        incomplete: listed.truncated || listed.errors.length > 0,
      };
    },
  }),
  defineOperation<ImportArguments>({
    name: 'import_assets',
    description: 'Import media into the media pool of a project: either files from the approved roots (paths) or a link to the internet (url). '
      + 'With paths, a folder imports every media file below it. The files stay where they are and must not be moved. Content the project already has is not added again: duplicates names the asset that has it. '
      + 'Files that could not be imported are listed in errors and unsupportedFiles. '
      + 'With url, a media file or the video on a page such as YouTube is downloaded. That takes minutes, so it returns a job at once: follow it with get_job, whose output names the asset. The project may be edited meanwhile. '
      + 'Only for what the user owns or is allowed to use. Pages that need a login do not work.',
    scope: 'import',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        expectedRevision: { ...EXPECTED_REVISION, description: `${EXPECTED_REVISION.description} Needed with paths, not used with url.` },
        paths: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: { type: 'string', pattern: ABSOLUTE_PATH },
          description: 'Absolute paths of files or folders, as list_media returns them.',
        },
        url: { type: 'string', pattern: '^[Hh][Tt][Tt][Pp][Ss]?://[^\\s\\u0000]+$', maxLength: 4096, description: 'Instead of paths: public address of a media file or of the page of one video.' },
        quality: { enum: LINK_QUALITIES, description: 'With url, for the page of a video: best, 1080p (default; needs no conversion on most sites), 720p, or audio for only the sound.' },
        requestId: { ...REQUEST_ID, description: `With url: ${REQUEST_ID.description}` },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, expectedRevision, paths, url, quality, requestId }, { principal }) {
      if ((paths === undefined) === (url === undefined)) throw new ApiError('invalid_request', 'Send either paths or url.');
      if (url !== undefined) {
        return { job: jobView(await startJob('import_link', { projectId, url, ...(quality ? { quality } : {}) }, principal, requestId)) };
      }
      if (quality !== undefined || requestId !== undefined) throw new ApiError('invalid_request', 'quality and requestId belong to url, not to paths.');
      if (expectedRevision === undefined) throw new ApiError('invalid_request', 'expectedRevision is required with paths.');
      return importFiles({ projectId, expectedRevision, paths: paths!, principal });
    },
  }),
];
