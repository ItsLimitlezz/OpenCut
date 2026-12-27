// Finding and deleting finished exports. The bytes travel over `downloadPath`.
import { type Artifact, artifactStore, deleteArtifact, openArtifact, readArtifactCheck } from '../artifacts.ts';
import { API_PREFIX, defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { PAGE, page, type PageArguments, PROJECT_ID, recordId } from '../schema.ts';

interface OneArtifact {
  readonly projectId: string;
  readonly artifactId: string;
}

const ONE_ARTIFACT = {
  type: 'object',
  properties: {
    projectId: PROJECT_ID,
    artifactId: recordId('Artifact id from list_artifacts or a completed job.'),
  },
  required: ['projectId', 'artifactId'],
  additionalProperties: false,
};

function withDownloadPath(artifact: Artifact): JsonObject {
  return { ...artifact, downloadPath: `${API_PREFIX}/artifacts/${artifact.projectId}/${artifact.id}` };
}

export const artifactOperations: readonly Operation[] = [
  defineOperation<{ readonly projectId: string } & PageArguments>({
    name: 'list_artifacts',
    description: 'List the finished exports of a project, newest first. Download one with GET on its downloadPath.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, ...PAGE },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run(args) {
      const { entries, nextOffset } = page(await artifactStore.list(args.projectId), args);
      return { projectId: args.projectId, artifacts: entries.map(withDownloadPath), nextOffset };
    },
  }),
  defineOperation<OneArtifact>({
    name: 'get_artifact',
    description: 'Describe one finished export: name, size, SHA-256 and the downloadPath to GET its bytes from.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: ONE_ARTIFACT,
    async run({ projectId, artifactId }) {
      const { artifact } = await openArtifact(projectId, artifactId);
      return { artifact: withDownloadPath(artifact) };
    },
  }),
  defineOperation<OneArtifact & { readonly includePicture?: boolean }>({
    name: 'get_export_check',
    description: 'What the check of a finished video found, if it was exported with check: true; its artifact then has the field check. Status error means that the check itself did not work.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      ...ONE_ARTIFACT,
      properties: {
        ...ONE_ARTIFACT.properties,
        includePicture: { type: 'boolean', description: 'Also the pictures before and after the first cuts, as one base64 image in evidence. Default false.' },
      },
    },
    async run({ projectId, artifactId, includePicture = false }) {
      const { evidence, ...check } = await readArtifactCheck(projectId, artifactId);
      return { projectId, artifactId, check: { ...check, ...(includePicture && evidence ? { evidence } : {}) } as unknown as JsonObject };
    },
  }),
  defineOperation<OneArtifact>({
    name: 'delete_artifact',
    description: 'Delete a finished export and its file for good. The project itself does not change.',
    scope: 'export',
    access: 'project',
    mutates: true,
    inputSchema: ONE_ARTIFACT,
    async run({ projectId, artifactId }) {
      await deleteArtifact(projectId, artifactId);
      return { projectId, artifactId, deleted: true };
    },
  }),
];
