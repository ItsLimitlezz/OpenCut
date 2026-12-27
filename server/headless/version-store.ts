// How the versions of a project are stored. The editor and every offline edit write to the same list, so
// entries this build cannot read stay in it but are not shown.
import type { ProjectDoc } from '../../src/editor/types.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { type Actor, ApiError, type JsonObject } from './contract.ts';
import { page, type PageArguments } from './schema.ts';

export interface Version {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly automatic?: boolean;
  /** Only on versions saved through this API. */
  readonly createdBy?: Actor;
  /** Of an automatic version: who changed the project right after it. */
  readonly changedBy?: Actor;
  readonly doc: ProjectDoc;
}

/** Any build of the editor may have written it, so no field is certain. */
export type StoredVersion = Partial<Version> | null;

export const versionsKey = (projectId: string) => `versions:${projectId}`;

function parseVersion(value: unknown): Version | null {
  const version = value as Partial<Version> | null;
  if (typeof version?.id !== 'string' || typeof version.name !== 'string' || typeof version.createdAt !== 'number') return null;
  const doc = runProjectMigrations(version.doc)?.doc;
  return doc ? { ...(version as Version), doc } : null;
}

export const entriesOf = (value: unknown): readonly StoredVersion[] => (Array.isArray(value) ? value : []);

/** Newest first. One at a time, because parsing converts the whole document in a version. */
function* readableVersions(value: unknown): Generator<Version> {
  const timeOf = (entry: StoredVersion) => (typeof entry?.createdAt === 'number' ? entry.createdAt : 0);
  for (const entry of [...entriesOf(value)].sort((left, right) => timeOf(right) - timeOf(left))) {
    const version = parseVersion(entry);
    if (version) yield version;
  }
}

export function requireVersion(value: unknown, versionId: string): Version {
  const version = parseVersion(entriesOf(value).find((entry) => entry?.id === versionId) ?? null);
  if (!version) throw new ApiError('not_found', `No version ${versionId} in this project. Use list_versions to see what there is.`);
  return version;
}

export function versionView({ id, name, createdAt, automatic, createdBy, changedBy }: Version): JsonObject {
  return { id, name, createdAt, automatic: automatic === true, ...(createdBy ? { createdBy } : {}), ...(changedBy ? { changedBy } : {}) };
}

export async function listVersionViews(projectId: string, pages: PageArguments): Promise<{
  readonly versions: readonly JsonObject[]; readonly nextOffset: number | null;
}> {
  const { value } = await getStoredEntry(versionsKey(projectId));
  const { entries, nextOffset } = page(readableVersions(value), pages);
  return { versions: entries.map(versionView), nextOffset };
}

export async function readVersion(projectId: string, versionId: string): Promise<Version> {
  return requireVersion((await getStoredEntry(versionsKey(projectId))).value, versionId);
}
