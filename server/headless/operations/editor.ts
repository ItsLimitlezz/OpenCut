// What only the web editor calls: whole documents, and who may save them. Everybody else edits with
// apply_edit. The arguments and results are in shared/hosted-editor.ts.
import type { EditorOperations, EditorView, OpenProjectResult } from '../../../shared/hosted-editor.ts';
import { listExternalProjects } from '../../external-agent/projects.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../../plugins/project-store.ts';
import type { WebUser } from '../../web/contract.ts';
import { ApiError, defineOperation, type Operation, type Principal, SCOPES, webUserId } from '../contract.ts';
import { assertNoHostFiles } from '../document-parts.ts';
import { runDocumentTask } from '../documents.ts';
import { EXPECTED_REVISION, PROJECT_ID, VERSION_ID } from '../schema.ts';
import { claimWriter, releaseWriter, renewWriter, saveDocument, watchProject, writerOf } from '../writer.ts';

type Arguments<Name extends keyof EditorOperations> = EditorOperations[Name][0];

/** Rejects when a person may not read media that a part of a document names. */
export type MediaCheck = (user: WebUser, part: unknown) => Promise<void>;

let checkMedia: MediaCheck = async () => {
  throw new ApiError('unavailable', 'This server cannot check yet who may use which media, so it stores no documents.');
};

/** The web listener knows the accounts and sets this when it starts. */
export function setMediaCheck(check: MediaCheck): void {
  checkMedia = check;
}

/** The gate gives everything to an admin only: a member is limited to a project or can only create one. */
function webUserOf(principal: Principal): WebUser {
  const { name, scopes, projectId } = principal;
  return { id: webUserId(principal)!, login: name, name, isAdmin: projectId === undefined && SCOPES.every((scope) => scopes.includes(scope)) };
}

const approvalFor = (principal: Principal) => async (part: unknown): Promise<void> => {
  assertNoHostFiles(part);
  await checkMedia(webUserOf(principal), part);
};

/** Goes with the project when it is deleted for good. */
const viewKey = (projectId: string, principal: Principal) => `web-own:${projectId}:${webUserId(principal)!}:view`;

const CLIENT_ID = { type: 'string', pattern: '^[\\w-]{1,100}$', description: 'Id that the window made up, and keeps over a reload.' };
const EPOCH = { type: 'integer', minimum: 1, description: 'Epoch of the lease from claim_writer.' };
const DOCUMENT = { type: 'object', description: 'The whole project document.' };
const NAME = { type: 'string', pattern: '\\S', maxLength: 200, description: 'Name shown in the project list.' };
const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

const LEASE = { projectId: PROJECT_ID, clientId: CLIENT_ID, epoch: EPOCH };
/** A closed object whose arguments are all required, apart from the optional ones. */
const schema = (required: Readonly<Record<string, object>>, optional: Readonly<Record<string, object>> = {}) => ({
  type: 'object', properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false,
});

const roleOf = ({ scopes }: Principal): OpenProjectResult['role'] => (
  scopes.includes('review') ? 'owner' : scopes.includes('edit') ? 'editor' : 'viewer');

export const editorOperations: readonly Operation[] = [
  defineOperation<Arguments<'open_project'>>({
    name: 'open_project',
    description: 'Read the whole document of a project, who edits it now, and where the caller was in it.',
    scope: 'read',
    access: 'project',
    audience: 'editor',
    mutates: false,
    inputSchema: schema({ projectId: PROJECT_ID }),
    async run({ projectId }, { principal }) {
      const [{ doc, revision }, projects, writer, view] = await Promise.all([
        runDocumentTask('open', { projectId }),
        listExternalProjects(),
        writerOf(projectId, principal),
        getStoredEntry(viewKey(projectId, principal)),
      ]);
      const result: OpenProjectResult = {
        doc: JSON.parse(doc),
        revision,
        name: projects.find(({ id }) => id === projectId)?.name ?? projectId,
        role: roleOf(principal),
        writer,
        view: view.found ? view.value as EditorView : null,
      };
      return { ...result };
    },
  }),
  defineOperation<Arguments<'watch_project'>>({
    name: 'watch_project',
    description: 'Wait until the project changes or somebody else starts or stops editing it.',
    scope: 'read',
    access: 'project',
    audience: 'editor',
    mutates: false,
    inputSchema: schema({
      projectId: PROJECT_ID,
      afterRevision: { ...EXPECTED_REVISION, description: 'Revision that the caller has.' },
      waitMs: { type: 'integer', minimum: 0, maximum: 25_000, description: 'Answer after this time at the latest.' },
    }, {
      writerEpoch: { type: 'integer', minimum: 0, description: 'From the previous reply. 0 while nobody edits. Without it, only the revision counts.' },
    }),
    run: (args, { principal, signal }) => watchProject({ ...args, principal, signal }),
  }),
  defineOperation<Arguments<'read_version_document'>>({
    name: 'read_version_document',
    description: 'Read the whole document of a saved version.',
    scope: 'read',
    access: 'project',
    audience: 'editor',
    mutates: false,
    inputSchema: schema({ projectId: PROJECT_ID, versionId: VERSION_ID }),
    run: async (args) => ({ doc: JSON.parse((await runDocumentTask('readVersion', args)).doc) as unknown }),
  }),
  defineOperation<Arguments<'save_editor_view'>>({
    name: 'save_editor_view',
    description: 'Remember where the caller is in a project, to go on there on another machine.',
    scope: 'read',
    access: 'project',
    audience: 'editor',
    mutates: true,
    inputSchema: schema({
      projectId: PROJECT_ID,
      timelineId: { type: 'string', minLength: 1, maxLength: 200, description: 'Timeline that is open.' },
      frame: { type: 'number', minimum: 0, description: 'Frame at the playhead.' },
    }, { zoom: { type: 'number', exclusiveMinimum: 0, description: 'Zoom of the timeline.' } }),
    async run({ projectId, ...view }, { principal }) {
      await setStoredEntry(viewKey(projectId, principal), view);
      return { saved: true };
    },
  }),
  defineOperation<Arguments<'claim_writer'>>({
    name: 'claim_writer',
    description: 'Become the one window that may save a project. Ends after 90 seconds unless renewed.',
    scope: 'edit',
    access: 'project',
    audience: 'editor',
    mutates: true,
    inputSchema: schema({ projectId: PROJECT_ID, clientId: CLIENT_ID, expectedRevision: EXPECTED_REVISION }, {
      takeover: { type: 'boolean', description: 'Take the project from whoever edits it now. What they have not saved stays with them.' },
    }),
    run: async (args, { principal }) => ({ ...await claimWriter({ ...args, principal }) }),
  }),
  defineOperation<Arguments<'renew_writer'>>({
    name: 'renew_writer',
    description: 'Keep the right to save a project.',
    scope: 'edit',
    access: 'project',
    audience: 'editor',
    mutates: true,
    inputSchema: schema(LEASE),
    run: async (args, { principal }) => ({ ...await renewWriter({ ...args, principal }) }),
  }),
  defineOperation<Arguments<'release_writer'>>({
    name: 'release_writer',
    description: 'Let others edit the project.',
    scope: 'edit',
    access: 'project',
    audience: 'editor',
    mutates: true,
    inputSchema: schema(LEASE),
    run: (args, { principal }) => releaseWriter({ ...args, principal }),
  }),
  defineOperation<Arguments<'save_project'>>({
    name: 'save_project',
    description: 'Store the whole document of a project. Sending the same document again changes nothing.',
    scope: 'edit',
    access: 'project',
    audience: 'editor',
    mutates: true,
    maxBodyBytes: MAX_DOCUMENT_BYTES,
    inputSchema: schema({ ...LEASE, expectedRevision: EXPECTED_REVISION, doc: DOCUMENT }),
    run: ({ expectedRevision, doc, ...lease }, { principal }) => (
      saveDocument({ ...lease, principal }, expectedRevision, doc as object, approvalFor(principal))),
  }),
  defineOperation<Arguments<'update_project'>>({
    name: 'update_project',
    description: 'Change the name or the description of a project, move it to the trash or take it out again.',
    scope: 'edit',
    access: 'open', // 'project' does not find what is in the trash.
    audience: 'editor',
    mutates: true,
    inputSchema: schema({ projectId: PROJECT_ID }, {
      name: NAME,
      description: { type: 'string', maxLength: 2000, description: 'What the project is about.' },
      trashed: { type: 'boolean', description: 'Whether the project is in the trash.' },
    }),
    async run({ projectId, name, description, trashed }, { principal }) {
      if (principal.projectId !== undefined && principal.projectId !== projectId) {
        throw new ApiError('forbidden', 'You have no access to this project.');
      }
      if (!(await listExternalProjects(true)).some(({ id }) => id === projectId)) {
        throw new ApiError('not_found', `No project ${projectId}.`);
      }
      await withAtomicProjectStore((store) => {
        const updatedAt = Date.now();
        store.writeEntry('projects', (store.readEntry('projects').value as Array<Record<string, unknown>>).map((project) => {
          if (project?.id !== projectId) return project;
          const { deletedAt, ...kept } = project;
          const isTrashed = trashed ?? deletedAt !== undefined;
          return {
            ...kept,
            updatedAt,
            ...(name === undefined ? {} : { name: name.trim() }),
            ...(description === undefined ? {} : { description: description.trim() }),
            ...(isTrashed ? { deletedAt: deletedAt ?? updatedAt } : {}),
          };
        }));
      });
      return { updated: true };
    },
  }),
  defineOperation<Arguments<'import_project_document'>>({
    name: 'import_project_document',
    description: 'Create a project from a whole document, for a file or a copy. Sending this twice creates two projects.',
    scope: 'create',
    access: 'library',
    audience: 'editor',
    mutates: true,
    maxBodyBytes: MAX_DOCUMENT_BYTES,
    inputSchema: schema({ name: NAME, doc: DOCUMENT }),
    run: ({ name, doc }, { principal }) => runDocumentTask('create', { name, doc: JSON.stringify(doc) }, approvalFor(principal)),
  }),
];
