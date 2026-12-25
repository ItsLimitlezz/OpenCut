// Media for the web editor, which edits its own copy of a project and only needs the files.
import { ApiError, defineOperation, type Operation } from '../contract.ts';
import { preparePreviews, type LightProfile } from '../previews.ts';
import { PROJECT_ID, recordId } from '../schema.ts';
import { publishUpload } from '../uploads.ts';
import { findMedia } from '../../web/media-access.ts';

export const editorMediaOperations: readonly Operation[] = [
  defineOperation<{ readonly projectId: string; readonly uploadId: string }>({
    name: 'publish_upload',
    audience: 'editor',
    description: 'Store a complete upload in the media library, always under a new name, without adding it to the project. For an editor that adds it to its own copy.',
    scope: 'upload',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, uploadId: recordId('Upload id from create_upload.') },
      required: ['projectId', 'uploadId'],
      additionalProperties: false,
    },
    async run({ projectId, uploadId }) {
      const published = await publishUpload(projectId, uploadId);
      // So that it is there, or on its way, once somebody plays the file.
      void preparePreviews([published.src.slice('/media/uploads/'.length)], '720p');
      return { ...published };
    },
  }),
  defineOperation<{ readonly projectId: string; readonly names: readonly string[]; readonly profile: LightProfile }>({
    name: 'prepare_previews',
    audience: 'editor',
    description: 'Prepare light copies of videos for the preview. It goes on after the reply. A name in neither list needs no copy or cannot have one.',
    scope: 'read',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        names: {
          type: 'array',
          maxItems: 500,
          items: { type: 'string', minLength: 1, maxLength: 300 },
          description: 'File names after /media/uploads/ in the project.',
        },
        profile: { enum: ['720p', '1080p'], description: 'Largest size of the copies.' },
      },
      required: ['projectId', 'names', 'profile'],
      additionalProperties: false,
    },
    async run({ projectId, names, profile }) {
      const found = await findMedia(names, [projectId]);
      const foreign = names.find((name) => !found.has(name));
      if (foreign !== undefined) throw new ApiError('not_found', `The project has no media file ${foreign}.`);
      return preparePreviews([...new Set(names)], profile);
    },
  }),
];
