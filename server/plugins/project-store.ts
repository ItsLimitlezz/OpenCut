import {
  isProjectStoreEntries,
  isProjectStoreKey,
  isProjectStoreRecord,
  projectIdFromProjectStoreKey,
} from '../../shared/project-store-validation.ts';
import type { ProjectStoreMutationResponse } from '../../shared/project-store-transport.ts';
import {
  mergeProjectEntries,
  mergeProjectIndex,
  mergeAgentSidecar,
  withoutDeletedProjects,
} from './project-store-entries.ts';
import { createAgentRuntimeStoreOperations } from './project-store-agent-runtime.ts';
import {
  executeImmediateExportRecoveryMutation,
  type ExportRecoveryLeaseInput,
} from './project-store-export-recovery.ts';
import {
  assertAgentSessionMigrationSafe,
  createAgentSessionStoreOperation,
  prepareAgentSessionMigrationEntries,
} from './project-store-agent-session.ts';
import { createProjectDocumentStoreOperation } from './project-store-project-document.ts';
import {
  initializeSqliteProjectStore,
  sqliteDeleteEntry,
  sqliteReadAll,
  sqliteReadEntry,
  sqliteReadKeys,
  sqliteImmediateTransaction,
  sqlitePatientTransaction,
  sqliteWriteAll,
  sqliteWriteEntry,
} from '../storage/sqlite-store.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { indexStoreKey, removeStoreKey } from '../storage/fulltext-search.ts';
import {
  createProjectStoreEntryAdapter,
  type LockedProjectStore,
  type StoredEntryValue,
} from './project-store-locked.ts';

export type {
  LockedProjectStore,
  StoredEntryValue,
} from './project-store-locked.ts';

const PROJECT_DOCUMENT_KEY = /^project:(.+)$/;
const PROJECT_EDIT_OWNERSHIP_PREFIX = 'project-edit-ownership:';
const VALID_PROJECT_ID = /^[a-zA-Z0-9_-]{1,160}$/;

interface StoreFile {
  version: 1;
  entries: Record<string, unknown>;
}



async function writeStoredEntry(key: string, value: unknown): Promise<void> {
  await sqliteWriteEntry(key, value);
  indexStoreKey(key, value);
}

function parseDeletedProjects(row: StoredEntryValue): Record<string, number> {
  if (!row.found) return {};
  if (!isProjectStoreRecord(row.value)) throw new Error('invalid deleted project registry');
  const entries = Object.entries(row.value);
  if (!entries.every(([id, deletedAt]) => VALID_PROJECT_ID.test(id) && typeof deletedAt === 'number')) {
    throw new Error('invalid deleted project registry');
  }
  return Object.fromEntries(entries) as Record<string, number>;
}

async function readDeletedProjects(): Promise<Record<string, number>> {
  return parseDeletedProjects(await sqliteReadEntry(DELETED_PROJECTS_KV_KEY));
}


export async function readStore(): Promise<StoreFile> {
  return serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const deletedIds = new Set(Object.keys(await readDeletedProjects()));
    const entries = withoutDeletedProjects(await sqliteReadAll(), deletedIds);
    if (!isProjectStoreEntries(entries)) throw new Error('invalid project store entries');
    return { version: 1, entries };
  });
}

export async function mergeStoredEntries(incoming: Record<string, unknown>): Promise<StoreFile> {
  if (!isProjectStoreEntries(incoming)) throw new Error('invalid project store entries');
  return serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const deletedIds = new Set(Object.keys(await readDeletedProjects()));
    const current = await sqliteReadAll();
    await assertAgentSessionMigrationSafe(createLockedProjectStore(deletedIds), current, incoming);
    const prepared = prepareAgentSessionMigrationEntries(current, incoming);
    const next: StoreFile = {
      version: 1,
      entries: mergeProjectEntries(current, prepared, deletedIds),
    };
    await sqliteWriteAll(next.entries);
    for (const [key, value] of Object.entries(next.entries)) {
      if (key.startsWith('chat:') || key.startsWith('project:')) indexStoreKey(key, value);
    }
    return next;
  });
}

export async function setStoredEntry(key: string, value: unknown): Promise<void> {
  if (!isProjectStoreKey(key)) throw new Error('invalid project store entry key');
  if (key.startsWith(PROJECT_EDIT_OWNERSHIP_PREFIX)
    || key.startsWith('agent-session-generation:')) {
    throw new Error('project store entry is server-managed');
  }
  await serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const deletedIds = new Set(Object.keys(await readDeletedProjects()));
    const projectId = projectIdFromProjectStoreKey(key);
    if (projectId && deletedIds.has(projectId)) return;
    if (key === 'projects') {
      // One transaction, or a project that another process adds meanwhile is no longer listed.
      const existing = sqliteImmediateTransaction((store) => {
        const current = store.readEntry('projects');
        const safeCurrent = withoutDeletedProjects(
          { projects: current.found ? current.value : [] },
          deletedIds,
        ).projects;
        const safe = withoutDeletedProjects({ projects: value }, deletedIds).projects;
        const listed = mergeProjectIndex(safeCurrent, safe).filter((item) => (
          isProjectStoreRecord(item) && typeof item.id === 'string' && store.readEntry(`project:${item.id}`).found
        ));
        store.writeEntry(key, listed);
        return listed;
      });
      indexStoreKey(key, existing);
      return;
    }
    if (key.startsWith('agent-runtime:') || key.startsWith('agent-session-runtime:')
      || key.startsWith('agent-artifact:') || key.startsWith('agent-session-artifact:')) {
      const current = await sqliteReadEntry(key);
      const sidecar = mergeAgentSidecar(key, current.value, value, current.found);
      if (sidecar.accepted) await writeStoredEntry(key, sidecar.value);
      return;
    }
    await writeStoredEntry(key, value);
  });
}


/** All or nothing, and against the list of projects as it is at that moment. */
function purgeProjectLocked(id: string, alongside?: (store: AtomicProjectStore) => void): void {
  const projects = sqliteImmediateTransaction((store) => {
    const deleted = parseDeletedProjects(store.readEntry(DELETED_PROJECTS_KV_KEY));
    store.writeEntry(DELETED_PROJECTS_KV_KEY, { ...deleted, [id]: Date.now() });
    store.deleteProjectEntries(id);
    const { value } = store.readEntry('projects');
    const listed = Array.isArray(value)
      ? value.filter((item) => !isProjectStoreRecord(item) || item.id !== id)
      : [];
    store.writeEntry('projects', listed);
    alongside?.(store);
    return listed;
  });
  indexStoreKey('projects', projects);
  removeStoreKey(`chat:${id}`);
  removeStoreKey(`project:${id}`);
}

/** Deletes a project for good. What `alongside` writes is there exactly if the project is not. */
export async function purgeStoredProject(projectId: string, alongside: (store: AtomicProjectStore) => void): Promise<void> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  await serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    purgeProjectLocked(projectId, alongside);
  });
}

export async function deleteStoredEntry(key: string): Promise<void> {
  if (!isProjectStoreKey(key)) throw new Error('invalid project store entry key');
  if (key.startsWith(PROJECT_EDIT_OWNERSHIP_PREFIX)
    || key.startsWith('agent-session-generation:')) {
    throw new Error('project store entry is server-managed');
  }
  await serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const projectId = PROJECT_DOCUMENT_KEY.exec(key)?.[1];
    if (projectId) {
      if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
      purgeProjectLocked(projectId);
    } else {
      await sqliteDeleteEntry(key);
      removeStoreKey(key);
    }
  });
}

const { createLockedProjectStore } = createProjectStoreEntryAdapter({
  writeStoredEntry,
});

export async function getStoredEntry(key: string): Promise<StoredEntryValue> {
  if (!isProjectStoreKey(key)) throw new Error('invalid project store entry key');
  await initializeSqliteProjectStore();
  const projectId = projectIdFromProjectStoreKey(key);
  if (projectId && Object.hasOwn(await readDeletedProjects(), projectId)) return { found: false };
  return sqliteReadEntry(key);
}

export async function getStoredKeys(prefix: string): Promise<string[]> {
  await initializeSqliteProjectStore();
  return sqliteReadKeys(prefix);
}

/**
 * Process-local ordering for project-store operations.
 *
 * The owner-safe cross-process file lease was removed (it caused "guard
 * busy" stalls and is unnecessary for a single-instance app). Within a single
 * process, multi-step store operations (project-document CAS, offline commits,
 * agent-runtime CAS, export-recovery) must still run in order so their
 * read-modify-write steps do not interleave: e.g. a browser editor registered
 * while an offline commit is in flight must observe the post-commit revision
 * (reload) rather than claim a stale frame. This chained promise serializes
 * concurrent project-store mutations in this process. Cross-process
 * safety on SQLite continues to come from WAL + busy_timeout.
 */
let projectStoreTail = Promise.resolve();
function serializeProjectStore<T>(task: () => Promise<T>): Promise<T> {
  const result = projectStoreTail.then(task, task);
  projectStoreTail = result.then(() => undefined, () => undefined);
  return result;
}

export async function withSerializedProjectStore<T>(
  work: (store: LockedProjectStore) => Promise<T>,
): Promise<T> {
  return serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const deletedIds = new Set(Object.keys(await readDeletedProjects()));
    return work(createLockedProjectStore(deletedIds));
  });
}

export interface AtomicProjectStore {
  readEntry: (key: string) => StoredEntryValue;
  writeEntry: (key: string, value: unknown) => void;
}

/**
 * Run one synchronous read-check-write step under SQLite's writer lock. Unlike
 * withSerializedProjectStore this also excludes other processes: an `occ` command
 * beside a running service cannot commit between the check and the write. A throw
 * rolls back every write. For project documents, their index, versions and
 * ownership; agent sidecars need the merge rules of the async store.
 */
export async function withAtomicProjectStore<T>(work: (store: AtomicProjectStore) => T): Promise<T> {
  return serializeProjectStore(async () => {
    await initializeSqliteProjectStore();
    const written = new Map<string, unknown>();
    const result = await sqlitePatientTransaction((sqlite) => {
      const deleted = parseDeletedProjects(sqlite.readEntry(DELETED_PROJECTS_KV_KEY));
      const belongsToDeleted = (key: string): boolean => {
        if (!isProjectStoreKey(key)) throw new Error('invalid project store entry key');
        const projectId = projectIdFromProjectStoreKey(key);
        return projectId !== undefined && Object.hasOwn(deleted, projectId);
      };
      return work({
        readEntry: (key) => (belongsToDeleted(key) ? { found: false } : sqlite.readEntry(key)),
        writeEntry: (key, value) => {
          if (belongsToDeleted(key)) throw new Error('project was deleted');
          sqlite.writeEntry(key, value);
          written.set(key, value);
        },
      });
    });
    // The search index writes through its own connection, so it waits for the commit.
    for (const [key, value] of written) indexStoreKey(key, value);
    return result;
  });
}

export const {
  writeAgentRuntime,
  updateStoredAgentRunLease,
} = createAgentRuntimeStoreOperations(withSerializedProjectStore);

export async function updateExportRecoveryLease(
  input: ExportRecoveryLeaseInput,
): Promise<ProjectStoreMutationResponse> {
  await initializeSqliteProjectStore();
  return sqliteImmediateTransaction((store) => (
    executeImmediateExportRecoveryMutation(store, input)
  ));
}

export const writeProjectDocument =
  createProjectDocumentStoreOperation(withSerializedProjectStore);

export const rotateAgentSession = createAgentSessionStoreOperation(withSerializedProjectStore);
