// Saved versions of a project. The editor and every offline edit write to the same
// list, so entries this build cannot read stay in it but are not shown.
import { randomUUID } from 'node:crypto';
import { revisionOf } from '../../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../../src/editor/types.ts';
import { runProjectMigrations } from '../../../src/persist/migrations/index.ts';
import { getStoredEntry, withAtomicProjectStore } from '../../plugins/project-store.ts';
import {
  actorOf, ApiError, defineOperation, OPERATOR, staleRevision, type Actor, type JsonObject, type Operation,
} from '../contract.ts';
import { EXPECTED_REVISION, PAGE, page, type PageArguments, PROJECT_ID } from '../schema.ts';
import { TIMELINE_PROPERTIES, timelineView, type TimelineArguments } from '../timeline-view.ts';
import { replaceDocument } from '../transaction.ts';

interface Version {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly automatic?: boolean;
  /** Only on versions saved through this API. */
  readonly createdBy?: Actor;
  readonly doc: ProjectDoc;
}

/** Any build of the editor may have written it, so no field is certain. */
type StoredVersion = Partial<Version> | null;

interface OneVersion {
  readonly projectId: string;
  readonly versionId: string;
}

// All versions of a project are one stored value, which every edit reads and writes
// whole. Without these limits, edits get slower with each saved version and in the end fail.
const MAX_NAMED = 100;
const MAX_NAMED_LENGTH = 32 * 1024 * 1024;

// Not a UUID pattern: older editors made ids such as v_mabc12_x1y2.
const VERSION_ID = { type: 'string', minLength: 1, maxLength: 200, description: 'Version id from list_versions.' };

const versionsKey = (projectId: string) => `versions:${projectId}`;

function parseVersion(value: unknown): Version | null {
  const version = value as Partial<Version> | null;
  if (typeof version?.id !== 'string' || typeof version.name !== 'string' || typeof version.createdAt !== 'number') return null;
  const doc = runProjectMigrations(version.doc)?.doc;
  return doc ? { ...(version as Version), doc } : null;
}

const entriesOf = (value: unknown): readonly StoredVersion[] => (Array.isArray(value) ? value : []);

/** Newest first. One at a time, because parsing converts the whole document in a version. */
function* readableVersions(value: unknown): Generator<Version> {
  const timeOf = (entry: StoredVersion) => (typeof entry?.createdAt === 'number' ? entry.createdAt : 0);
  for (const entry of [...entriesOf(value)].sort((left, right) => timeOf(right) - timeOf(left))) {
    const version = parseVersion(entry);
    if (version) yield version;
  }
}

function requireVersion(value: unknown, versionId: string): Version {
  const version = parseVersion(entriesOf(value).find((entry) => entry?.id === versionId) ?? null);
  if (!version) throw new ApiError('not_found', `No version ${versionId} in this project. Use list_versions to see what there is.`);
  return version;
}

function requireRoom(versions: readonly StoredVersion[]): void {
  const named = versions.filter((entry) => entry?.automatic !== true);
  if (named.length === 1 || (named.length <= MAX_NAMED && JSON.stringify(named).length <= MAX_NAMED_LENGTH)) return;
  throw new ApiError(
    'conflict',
    `A project can have ${MAX_NAMED} saved versions, or fewer if it is large. Delete some with delete_version first.`,
  );
}

function versionView({ id, name, createdAt, automatic, createdBy }: Version): JsonObject {
  return { id, name, createdAt, automatic: automatic === true, ...(createdBy ? { createdBy } : {}) };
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
      const { value } = await getStoredEntry(versionsKey(args.projectId));
      const { entries, nextOffset } = page(readableVersions(value), args);
      return { projectId: args.projectId, versions: entries.map(versionView), nextOffset };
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
      const { value } = await getStoredEntry(versionsKey(args.projectId));
      const version = requireVersion(value, args.versionId);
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
    async run({ projectId, versionId, expectedRevision }) {
      const { value } = await getStoredEntry(versionsKey(projectId));
      const { doc } = requireVersion(value, versionId);
      return { projectId, versionId, ...await replaceDocument({ projectId, expectedRevision, doc }) };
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
        if (principal.id !== OPERATOR.id && createdBy?.id !== principal.id) {
          throw new ApiError('forbidden', 'This key did not save this version, so it cannot delete it.');
        }
        store.writeEntry(versionsKey(projectId), entriesOf(value).filter((entry) => entry?.id !== versionId));
      });
      return { projectId, versionId, deleted: true };
    },
  }),
];
