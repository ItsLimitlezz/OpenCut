// Projects and versions of a server, in the form the editor's stores use. projectStore.ts and versionStore.ts
// come here when the page is hosted; nothing is read from or written to this browser.
import type { ProjectDoc } from '../editor/types';
import { runProjectMigrations } from '../persist/migrations';
import type { ProjectMeta, ProjectSaveResult } from '../persist/projectStoreCoordinators';
import { activeSession } from './activeSession';
import { callOperation, OperationError } from './headlessClient';

const PAGE = 500;

async function readPages<Entry>(name: string, field: string, args: object): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page: Record<string, unknown> = await callOperation(name, { ...args, offset, limit: PAGE });
    entries.push(...page[field] as Entry[]);
    offset = page.nextOffset as number | null;
  }
  return entries;
}

export const readHostedDocument = (stored: unknown): ProjectDoc | null => runProjectMigrations(stored)?.doc ?? null;

export function listHostedProjects(): Promise<ProjectMeta[]> {
  return readPages('list_projects', 'projects', {});
}

export async function loadHostedProject(projectId: string, signal?: AbortSignal): Promise<ProjectDoc | null> {
  return readHostedDocument((await callOperation('open_project', { projectId }, signal)).doc);
}

export async function createHostedProject(name: string, doc: ProjectDoc, description?: string): Promise<ProjectMeta> {
  const { projectId } = await callOperation('import_project_document', { name, doc });
  if (description) await callOperation('update_project', { projectId, description });
  return { id: projectId, name, updatedAt: Date.now(), ...(description ? { description } : {}) };
}

/** Returns the project as it is listed afterwards, or null for one in the trash. */
export async function updateHostedProject(
  projectId: string,
  change: { readonly name?: string; readonly description?: string; readonly trashed?: boolean },
): Promise<ProjectMeta | null> {
  await callOperation('update_project', { projectId, ...change });
  if (change.trashed) return null;
  return (await listHostedProjects()).find(({ id }) => id === projectId) ?? null;
}

/** Saves the open project; no other can be saved from a window. */
export async function saveHostedProject(projectId: string, doc: ProjectDoc): Promise<ProjectSaveResult> {
  const saved = await activeSession(projectId)?.commit(doc) ?? false;
  return { projectId, revision: 0, epoch: 0, status: saved ? 'saved' : 'failed', saved, indexUpdated: saved };
}

export interface HostedVersion {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly automatic: boolean;
  readonly changedBy?: { readonly name: string };
}

export function listHostedVersions(projectId: string): Promise<HostedVersion[]> {
  return readPages('list_versions', 'versions', { projectId });
}

export async function loadHostedVersion(projectId: string, versionId: string): Promise<ProjectDoc | null> {
  return readHostedDocument((await callOperation('read_version_document', { projectId, versionId })).doc);
}

const FLUSH_MS = 15_000;

/** The server names the version of what it has, so what is on the screen must get there first. */
export async function saveHostedVersion(projectId: string, name: string): Promise<HostedVersion> {
  const session = activeSession(projectId);
  if (session && !await session.flush(FLUSH_MS)) {
    throw new OperationError('unsaved', 'The last changes are not on the server yet, so this version was not saved. Try again once they are.');
  }
  const { version } = await callOperation<{ version: HostedVersion }>('save_version', { projectId, name });
  return version;
}

export async function deleteHostedVersion(projectId: string, versionId: string): Promise<void> {
  await callOperation('delete_version', { projectId, versionId });
}
