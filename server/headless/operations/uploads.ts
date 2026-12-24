import { API_PREFIX, defineOperation, UPLOAD_CHUNK_BYTES, type Operation } from '../contract.ts';
import { EXPECTED_REVISION, PAGE, page, PROJECT_ID, recordId, type PageArguments } from '../schema.ts';
import {
  cancelUpload,
  completeUpload,
  createUpload,
  importUpload,
  requireUpload,
  uploads,
} from '../uploads.ts';

const UPLOAD_ID = recordId('Upload id from create_upload or list_uploads.');

interface UploadArguments {
  readonly projectId: string;
  readonly uploadId: string;
}

export const uploadOperations: readonly Operation[] = [
  defineOperation<{ projectId: string; fileName: string; sizeBytes: number }>({
    name: 'create_upload',
    description: 'Start sending a media file to the server. PUT its bytes in order to uploadPath?offset=N, at most chunkBytes at a time, then call complete_upload and import_upload. An upload is removed 7 days after its last change, but a generated video not before it is imported.',
    scope: 'upload',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        fileName: { type: 'string', description: 'Plain file name with its extension, such as interview.mp4. The imported asset gets this name.' },
        sizeBytes: { type: 'integer', minimum: 1, description: 'Exact size of the file in bytes.' },
      },
      required: ['projectId', 'fileName', 'sizeBytes'],
      additionalProperties: false,
    },
    run: async (args, { principal }) => {
      const upload = await createUpload({ ...args, principal });
      return {
        upload,
        chunkBytes: UPLOAD_CHUNK_BYTES,
        uploadPath: `${API_PREFIX}/uploads/${upload.projectId}/${upload.id}`,
      };
    },
  }),
  defineOperation<UploadArguments>({
    name: 'get_upload',
    description: 'Read one upload. receivedBytes is the offset at which the next chunk must start.',
    scope: 'upload',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, uploadId: UPLOAD_ID },
      required: ['projectId', 'uploadId'],
      additionalProperties: false,
    },
    run: async ({ projectId, uploadId }) => ({ upload: await requireUpload(projectId, uploadId) }),
  }),
  defineOperation<PageArguments & { projectId: string }>({
    name: 'list_uploads',
    description: 'List the uploads of a project, newest first. status is receiving, ready or imported.',
    scope: 'upload',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, ...PAGE },
      required: ['projectId'],
      additionalProperties: false,
    },
    run: async ({ projectId, ...range }) => {
      const { entries, nextOffset } = page(await uploads.list(projectId), range);
      return { projectId, uploads: entries, nextOffset };
    },
  }),
  defineOperation<UploadArguments & { sha256: string }>({
    name: 'complete_upload',
    description: 'Finish an upload after its last byte. If the checksum does not match, the upload starts over at offset 0 and the call fails with checksum_mismatch.',
    scope: 'upload',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        uploadId: UPLOAD_ID,
        sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'SHA-256 of the whole file, in lowercase hex.' },
      },
      required: ['projectId', 'uploadId', 'sha256'],
      additionalProperties: false,
    },
    run: async ({ projectId, uploadId, sha256 }) => ({ upload: await completeUpload(projectId, uploadId, sha256) }),
  }),
  defineOperation<UploadArguments & { expectedRevision: string }>({
    name: 'import_upload',
    description: 'Add a complete upload to the media pool of the project. Content the project already has is not added again: duplicates names the asset that has it. '
      + 'Each upload can be imported once.',
    scope: 'upload',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, uploadId: UPLOAD_ID, expectedRevision: EXPECTED_REVISION },
      required: ['projectId', 'uploadId', 'expectedRevision'],
      additionalProperties: false,
    },
    run: async (args, { principal }) => ({
      ...await importUpload({ ...args, principal }),
      uploadId: args.uploadId,
    }),
  }),
  defineOperation<UploadArguments>({
    name: 'cancel_upload',
    description: 'Delete an upload and its bytes. An asset that was imported from it stays.',
    scope: 'upload',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, uploadId: UPLOAD_ID },
      required: ['projectId', 'uploadId'],
      additionalProperties: false,
    },
    run: async ({ projectId, uploadId }) => {
      await cancelUpload(projectId, uploadId);
      return { projectId, uploadId, cancelled: true };
    },
  }),
];
