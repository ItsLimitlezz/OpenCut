// Saved versions of a project.
import { randomUUID } from 'node:crypto';
import { revisionOf } from '../../../src/agent/external-edit-session.ts';
import { runProjectMigrations } from '../../../src/persist/migrations/index.ts';
import { withAtomicProjectStore } from '../../plugins/project-store.ts';
import {
  actorOf, ApiError, defineOperation, OPERATOR, staleRevision, type Operation, webUserId,
} from '../contract.ts';
import { runDocumentTask } from '../documents.ts';
import { EXPECTED_REVISION, PAGE, type PageArguments, PROJECT_ID, VERSION_ID } from '../schema.ts';
import { TIMELINE_PROPERTIES, timelineView, type TimelineArguments } from '../timeline-view.ts';
import { replaceDocument } from '../transaction.ts';
import {
  entriesOf, readVersion, requireVersion, type StoredVersion, type Version, versionsKey, versionView,
} from '../version-store.ts';

interface OneVersion {
  readonly projectId: string;
  readonly versionId: string;
}

// All versions of a project are one stored value, which every edit reads and writes
// whole. Without these limits, edits get slower with each saved version and in the end fail.
const MAX_NAMED = 100;
const MAX_NAMED_LENGTH = 32 * 1024 * 1024;

function requireRoom(versions: readonly StoredVersion[]): void {
  const named = versions.filter((entry) => entry?.automatic !== true);
  if (named.length === 1 || (named.length <= MAX_NAMED && JSON.stringify(named).length <= MAX_NAMED_LENGTH)) return;
  throw new ApiError(
    'conflict',
    `A project can have ${MAX_NAMED} saved versions, or fewer if it is large. Delete some with delete_version first.`,
  );
}

export const versionOperations: readonly Operation[] = [
  defineOperation<{ readonly projectId: string } & PageArguments>({
    name: 'list_versions',
    description: 'List the saved versions of a project, newest first. Automatic ones were kept before an edit; only the latest 30 of those stay, or fewer if the project is large.',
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
      return { projectId: args.projectId, ...await runDocumentTask('listVersions', args) };
    },
  }),
  defineOperation<OneVersion & TimelineArguments>({
    name: 'read_version',
    description: 'Read the timeline of a saved version, in the same form as read_timeline. The project does not change.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, versionId: VERSION_ID, ...TIMELINE_PROPERTIES },
      required: ['projectId', 'versionId'],
      additionalProperties: false,
    },
    async run(args) {
      const version = await readVersion(args.projectId, args.versionId);
      return { projectId: args.projectId, version: versionView(version), ...timelineView(version.doc, args) };
    },
  }),
  defineOperation<{ readonly projectId: string; readonly name: string; readonly expectedRevision?: string }>({
    name: 'save_version',
    description: 'Save the project as it is now under a name, to restore later. Unlike automatic versions, it stays until someone deletes it.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        name: { type: 'string', pattern: '\\S', maxLength: 200, description: 'Name to recognise the version by.' },
        expectedRevision: {
          ...EXPECTED_REVISION,
          description: 'Save only if the project is still at this revision; otherwise the call fails with stale_revision.',
        },
      },
      required: ['projectId', 'name'],
      additionalProperties: false,
    },
    async run({ projectId, name, expectedRevision }, { principal }) {
      const version = await withAtomicProjectStore((store): Version => {
        const doc = runProjectMigrations(store.readEntry(`project:${projectId}`).value)?.doc;
        if (!doc) throw new ApiError('not_found', `No project ${projectId}.`);
        const revision = revisionOf(doc);
        if (expectedRevision && expectedRevision !== revision) throw staleRevision(expectedRevision, revision);
        const saved: Version = {
          id: randomUUID(),
          name: name.trim(),
          createdAt: Date.now(),
          automatic: false,
          createdBy: actorOf(principal),
          doc,
        };
        const versions = [saved, ...entriesOf(store.readEntry(versionsKey(projectId)).value)];
        requireRoom(versions);
        store.writeEntry(versionsKey(projectId), versions);
        return saved;
      });
      return { projectId, version: versionView(version) };
    },
  }),
  defineOperation<OneVersion & { readonly expectedRevision: string }>({
    name: 'restore_version',
    description: 'Replace the whole project with a saved version. The cut from before stays in list_versions, so this can be undone.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, versionId: VERSION_ID, expectedRevision: EXPECTED_REVISION },
      required: ['projectId', 'versionId', 'expectedRevision'],
      additionalProperties: false,
    },
    async run({ projectId, versionId, expectedRevision }, { principal }) {
      const { doc } = await readVersion(projectId, versionId);
      return { projectId, versionId, ...await replaceDocument({ projectId, expectedRevision, doc, changedBy: actorOf(principal) }) };
    },
  }),
  defineOperation<OneVersion>({
    name: 'delete_version',
    description: 'Delete a saved version for good. A machine key can delete only the versions that it saved itself.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, versionId: VERSION_ID },
      required: ['projectId', 'versionId'],
      additionalProperties: false,
    },
    async run({ projectId, versionId }, { principal }) {
      await withAtomicProjectStore((store) => {
        const { value } = store.readEntry(versionsKey(projectId));
        const { createdBy } = requireVersion(value, versionId);
        // The others are what a person falls back on when a key has made bad edits.
        const isPerson = webUserId(principal) !== undefined;
        const isOwner = principal.id === OPERATOR.id || (isPerson && principal.scopes.includes('review'));
        if (!isOwner && createdBy?.id !== principal.id) {
          throw new ApiError('forbidden', isPerson
            ? 'You did not save this version. Ask an owner of the project to delete it.'
            : 'This key did not save this version, so it cannot delete it.');
        }
        store.writeEntry(versionsKey(projectId), entriesOf(value).filter((entry) => entry?.id !== versionId));
      });
      return { projectId, versionId, deleted: true };
    },
  }),
];
