import { randomUUID } from 'node:crypto';
import {
  getStoredEntry,
  withAtomicProjectStore,
  withSerializedProjectStore,
} from '../plugins/project-store.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import {
  revisionOf,
  type ExternalDraftCheckpoint,
} from '../../src/agent/external-edit-session.ts';
import type { Operation } from '../../src/agent/proposal.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import {
  projectEditOwnershipKey,
  projectEditOwnershipMatches,
  renewedProjectEditOwnership,
  type ProjectEditOwnershipClaim,
} from './project-edit-ownership.ts';

const VALID_PROJECT_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const MAX_AUTOMATIC_VERSIONS = 30;
/** All versions are one stored value, which every edit writes whole. Longer than half a gigabyte, it cannot be stored. */
const MAX_AUTOMATIC_LENGTH = 64 * 1024 * 1024;
const CHECKPOINT_PREFIX = 'offline-edit-session:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedOperation(value: unknown): Operation | null {
  if (!isRecord(value) || typeof value.tool !== 'string' || !isRecord(value.args)
    || typeof value.action !== 'string' || typeof value.target !== 'string'
    || typeof value.impact !== 'string' || !Array.isArray(value.actions)) return null;
  const actions = value.actions.filter((action) => isRecord(action) && typeof action.type === 'string');
  if (actions.length !== value.actions.length) return null;
  return {
    tool: value.tool,
    args: value.args,
    actions: actions as Operation['actions'],
    action: value.action,
    target: value.target,
    impact: value.impact,
    ...(typeof value.callCount === 'number' ? { callCount: value.callCount } : {}),
    ...(typeof value.rationale === 'string' ? { rationale: value.rationale } : {}),
  };
}

function normalizedCheckpoint(
  value: unknown,
  expectedRevision: string,
): ExternalDraftCheckpoint | null {
  if (!isRecord(value) || value.version !== 1 || value.baseRevision !== expectedRevision
    || typeof value.sessionId !== 'string' || typeof value.clientName !== 'string'
    || (value.approvalMode !== 'auto' && value.approvalMode !== 'manual')
    || typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number'
    || !Array.isArray(value.operations)) return null;
  const draftDoc = normalizedProject(value.draftDoc);
  const operations = value.operations.map(normalizedOperation);
  if (!draftDoc || operations.some((operation) => operation === null)) return null;
  return {
    version: 1,
    sessionId: value.sessionId,
    clientName: value.clientName,
    approvalMode: value.approvalMode,
    baseRevision: expectedRevision,
    draftDoc,
    operations: operations as Operation[],
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export interface OfflineStoredProject {
  projectId: string;
  doc: ProjectDoc;
  revision: string;
}

export type OfflineProjectCommitStatus =
  | 'applied'
  | 'stale'
  | 'browser-takeover';

export interface OfflineProjectCommitResult {
  status: OfflineProjectCommitStatus;
  revision?: string;
  automaticVersionCreated?: boolean;
  ownership?: ProjectEditOwnershipClaim;
}

export interface OfflineProjectCommitInput {
  projectId: string;
  expectedRevision: string;
  doc: ProjectDoc;
  ownership: ProjectEditOwnershipClaim;
  /**
   * Called under the store lock when the stored project revision no longer
   * matches expectedRevision. Return the merged document to commit, or null to
   * refuse the write as stale. Merging here (rather than only before the call)
   * closes the window between validation and commit while still refusing
   * genuinely conflicting edits.
   */
  reconcileLiveDoc?: (liveDoc: ProjectDoc) => ProjectDoc | null;
  canCommit: () => boolean;
  /** Name of the version that keeps the project as it was before. */
  versionName?: string;
  /** Who makes this change, for that version. */
  changedBy?: { readonly id: string; readonly name: string };
  /** More entries for the same transaction: what must never be stored without the edit, or the edit without it. */
  alongside?: Readonly<Record<string, unknown>>;
  /** For saves that follow each other quickly: keep a version only when the newest automatic one is older than this. */
  automaticVersionEveryMs?: number;
}

function normalizedProject(value: unknown): ProjectDoc | null {
  return runProjectMigrations(value)?.doc ?? null;
}

function automaticVersionEntries(
  value: unknown, before: ProjectDoc, now: number, { versionName: name = '离线编辑前自动版本', changedBy }: Pick<OfflineProjectCommitInput, 'versionName' | 'changedBy'>,
): {
  entries: unknown[];
  created: boolean;
} {
  const current = Array.isArray(value) ? value : [];
  let latest: unknown = null;
  let latestAt = -1;
  for (const entry of current) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const createdAt = 'createdAt' in entry && typeof entry.createdAt === 'number'
      ? entry.createdAt
      : -1;
    if (createdAt > latestAt) {
      latest = entry;
      latestAt = createdAt;
    }
  }
  // One that the headless API saved does not count: whoever saved it may delete it again.
  const latestDoc = latest && typeof latest === 'object' && 'doc' in latest && !('createdBy' in latest)
    ? normalizedProject(latest.doc)
    : null;
  const beforeText = JSON.stringify(before);
  if (latestDoc && JSON.stringify(latestDoc) === beforeText) {
    return { entries: current, created: false };
  }
  const added = [{
    id: randomUUID(),
    name,
    createdAt: now,
    automatic: true,
    ...(changedBy ? { changedBy } : {}),
    doc: before,
  }, ...current];
  let automaticCount = 0;
  let automaticLength = 0;
  return {
    entries: added.filter((entry) => {
      const automatic = entry !== null
        && typeof entry === 'object'
        && !Array.isArray(entry)
        && 'automatic' in entry
        && entry.automatic === true;
      if (!automatic) return true;
      automaticCount += 1;
      const { length } = JSON.stringify(entry);
      const fits = automaticCount === 1
        || (automaticCount <= MAX_AUTOMATIC_VERSIONS && automaticLength + length <= MAX_AUTOMATIC_LENGTH);
      if (fits) automaticLength += length;
      // One that this build cannot read may be from a newer one, so it is not ours to drop.
      return fits || !normalizedProject((entry as { doc?: unknown }).doc);
    }),
    created: true,
  };
}

/** By project, when this process last saw or made an automatic version. Reading all versions for each save would be slow. */
const automaticVersionAt = new Map<string, number>();

function newestAutomaticVersionAt(value: unknown): number {
  return Math.max(0, ...(Array.isArray(value) ? value : []).map((entry) => (
    isRecord(entry) && entry.automatic === true && typeof entry.createdAt === 'number' ? entry.createdAt : 0)));
}

function updatedProjectIndex(value: unknown, projectId: string, now: number): unknown[] {
  const current = Array.isArray(value) ? value : [];
  let found = false;
  const updated = current.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    if (!('id' in entry) || entry.id !== projectId) return entry;
    found = true;
    return { ...entry, updatedAt: now };
  });
  if (!found) updated.push({ id: projectId, name: projectId, updatedAt: now });
  return updated.sort((left, right) => {
    const time = (entry: unknown): number => {
      if (!entry || typeof entry !== 'object' || !('updatedAt' in entry)) return 0;
      return typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
    };
    return time(right) - time(left);
  });
}

/** Check and write in one transaction, so no other process can commit in between. */
async function commitIfCurrent(
  input: OfflineProjectCommitInput,
  normalizedDoc: ProjectDoc,
): Promise<OfflineProjectCommitResult> {
  const projectKey = `project:${input.projectId}`;
  const versionsKey = `versions:${input.projectId}`;
  const ownershipKey = projectEditOwnershipKey(input.projectId);
  let versionAt: number | undefined;
  const result = await withAtomicProjectStore<OfflineProjectCommitResult>((store) => {
    const project = store.readEntry(projectKey);
    const before = project.found ? normalizedProject(project.value) : null;
    if (!before) return { status: 'stale' };
    let commitDoc = normalizedDoc;
    if (revisionOf(before) !== input.expectedRevision) {
      if (!input.reconcileLiveDoc) return { status: 'stale' };
      let reconciled: ProjectDoc | null;
      try {
        reconciled = input.reconcileLiveDoc(before);
      } catch {
        reconciled = null;
      }
      const normalizedReconciled = reconciled ? normalizedProject(reconciled) : null;
      if (!normalizedReconciled) return { status: 'stale' };
      commitDoc = normalizedReconciled;
    }
    if (!input.canCommit()) return { status: 'browser-takeover' };
    if (!projectEditOwnershipMatches(store.readEntry(ownershipKey).value, input.ownership)) {
      return { status: 'browser-takeover' };
    }
    const now = Date.now();
    const nextRevision = revisionOf(commitDoc);
    const { automaticVersionEveryMs: every } = input;
    const isRecent = (at = 0) => every !== undefined && Math.abs(now - at) < every;
    let versions: ReturnType<typeof automaticVersionEntries> | undefined;
    if (!isRecent(automaticVersionAt.get(input.projectId))) {
      const stored = store.readEntry(versionsKey).value;
      const newestAt = newestAutomaticVersionAt(stored);
      if (!isRecent(newestAt)) versions = automaticVersionEntries(stored, before, now, input);
      versionAt = versions ? now : newestAt;
    }
    const changes = {
      ...input.alongside,
      ...(versions ? { [versionsKey]: versions.entries } : {}),
      projects: updatedProjectIndex(store.readEntry('projects').value, input.projectId, now),
      [projectKey]: commitDoc,
      [ownershipKey]: renewedProjectEditOwnership(input.ownership, nextRevision, now),
    };
    for (const [key, value] of Object.entries(changes)) store.writeEntry(key, value);
    return {
      status: 'applied',
      revision: nextRevision,
      automaticVersionCreated: versions?.created ?? false,
      ownership: { ...input.ownership, baseRevision: nextRevision },
    };
  });
  if (versionAt !== undefined) automaticVersionAt.set(input.projectId, versionAt); // Only now is it stored.
  return result;
}

export async function loadOfflineStoredProject(projectId: string): Promise<OfflineStoredProject | null> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  const entry = await getStoredEntry(`project:${projectId}`);
  const doc = entry.found ? normalizedProject(entry.value) : null;
  return doc ? { projectId, doc, revision: revisionOf(doc) } : null;
}
export type OfflineCheckpointSaveStatus = 'saved' | 'stale' | 'browser-takeover';
export interface OfflineCheckpointSaveInput {
  projectId: string;
  expectedRevision: string;
  checkpoint: ExternalDraftCheckpoint;
  ownership: ProjectEditOwnershipClaim;
  canSave: () => boolean;
}


export async function loadOfflineEditCheckpoint(
  projectId: string,
  expectedRevision: string,
): Promise<ExternalDraftCheckpoint | null> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  const entry = await getStoredEntry(`${CHECKPOINT_PREFIX}${projectId}`);
  if (!entry.found) return null;
  if (isRecord(entry.value) && typeof entry.value.version === 'number' && entry.value.version > 1) {
    throw new Error(`offline edit checkpoint version ${entry.value.version} is not supported`);
  }
  const checkpoint = normalizedCheckpoint(entry.value, expectedRevision);
  if (checkpoint) return checkpoint;
  if (isRecord(entry.value) && entry.value.version === 1
    && entry.value.baseRevision !== expectedRevision) return null;
  throw new Error('offline edit checkpoint is corrupt');
}

export async function saveOfflineEditCheckpoint(
  input: OfflineCheckpointSaveInput,
): Promise<OfflineCheckpointSaveStatus> {
  if (!VALID_PROJECT_ID.test(input.projectId)) throw new Error('invalid project id');
  const checkpoint = normalizedCheckpoint(input.checkpoint, input.expectedRevision);
  if (!checkpoint) throw new Error('invalid offline edit checkpoint');
  return withSerializedProjectStore(async (store) => {
    const project = await store.readEntry(`project:${input.projectId}`);
    const doc = project.found ? normalizedProject(project.value) : null;
    if (!doc || revisionOf(doc) !== input.expectedRevision) return 'stale';
    const ownershipKey = projectEditOwnershipKey(input.projectId);
    const ownership = await store.readEntry(ownershipKey);
    if (!projectEditOwnershipMatches(ownership.value, input.ownership)) return 'browser-takeover';
    if (!input.canSave()) return 'browser-takeover';
    const key = `${CHECKPOINT_PREFIX}${input.projectId}`;
    const previous = await store.readEntry(key);
    if (previous.found) {
      if (isRecord(previous.value)
        && typeof previous.value.version === 'number'
        && previous.value.version > 1) {
        throw new Error(`offline edit checkpoint version ${previous.value.version} is not supported`);
      }
      if (!isRecord(previous.value)
        || previous.value.version !== 1
        || typeof previous.value.baseRevision !== 'string'
        || !normalizedCheckpoint(previous.value, previous.value.baseRevision)) {
        throw new Error('offline edit checkpoint is corrupt');
      }
    }
    await store.writeEntry(key, checkpoint);
    if (input.canSave()) {
      await store.writeEntry(
        ownershipKey,
        renewedProjectEditOwnership(input.ownership, input.expectedRevision),
      );
      return 'saved';
    }
    if (previous.found) await store.writeEntry(key, previous.value);
    else await store.removeEntry(key);
    return 'browser-takeover';
  });
}

export async function deleteOfflineEditCheckpoint(
  projectId: string,
  sessionId: string,
  ownership: ProjectEditOwnershipClaim,
): Promise<void> {
  if (!VALID_PROJECT_ID.test(projectId)) throw new Error('invalid project id');
  await withSerializedProjectStore(async (store) => {
    const owned = await store.readEntry(projectEditOwnershipKey(projectId));
    if (!projectEditOwnershipMatches(owned.value, ownership)) return;
    const key = `${CHECKPOINT_PREFIX}${projectId}`;
    const current = await store.readEntry(key);
    if (!current.found) return;
    if (!isRecord(current.value)
      || typeof current.value.version !== 'number'
      || current.value.version !== 1
      || typeof current.value.baseRevision !== 'string'
      || !normalizedCheckpoint(current.value, current.value.baseRevision)) {
      throw new Error('offline edit checkpoint is corrupt or unsupported');
    }
    if (current.value.sessionId === sessionId) await store.removeEntry(key);
  });
}

export async function commitOfflineStoredProject(
  input: OfflineProjectCommitInput,
): Promise<OfflineProjectCommitResult> {
  if (!VALID_PROJECT_ID.test(input.projectId)) throw new Error('invalid project id');
  const normalizedDoc = normalizedProject(input.doc);
  if (!normalizedDoc) throw new Error('invalid edited project document');
  return commitIfCurrent(input, normalizedDoc);
}
