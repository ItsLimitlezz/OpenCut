// Every project write the headless API makes. The caller names the exact revision
// it edited; if anything else is stored at commit time, nothing is written.
import { randomUUID } from 'node:crypto';
import { revisionOf, type ExternalDraftCheckpoint } from '../../src/agent/external-edit-session.ts';
import { WHOLE_TIMELINE } from '../../src/agent/proposal.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { clientErrorMessage } from '../error-scrub.ts';
import { ExternalEditorCallError, isProjectConnected } from '../external-agent/broker.ts';
import { offlineEditorCatalogs } from '../external-agent/offline-catalogs.ts';
import { executeOfflineTool } from '../external-agent/offline-executor.ts';
import {
  commitOfflineStoredProject,
  loadOfflineStoredProject,
  type OfflineProjectCommitInput,
  type OfflineProjectCommitResult,
  type OfflineStoredProject,
} from '../external-agent/offline-project-store.ts';
import { OfflineExternalEditRuntime, type OfflineEditPersistence } from '../external-agent/offline-runtime.ts';
import { DEFAULT_PERSISTENCE } from '../external-agent/offline-runtime-support.ts';
import {
  claimOfflineProjectOwnership, projectEditOwnershipKey, releaseProjectEditOwnership,
} from '../external-agent/project-edit-ownership.ts';
import { parseProjectEditOwnership, type ProjectEditOwnershipClaim } from '../external-agent/project-edit-ownership-codec.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { type Actor, actorOf, ApiError, staleRevision, type JsonObject, type Principal } from './contract.ts';
import { storageFailure } from './dispatch.ts';
import { withProjectLock } from './lock.ts';
import { assertAllowedSources } from './source-guard.ts';
import { isWebLease } from './writer.ts';

export interface EditStep {
  readonly tool: string;
  readonly args: JsonObject;
}

export interface EditInput {
  readonly projectId: string;
  readonly expectedRevision: string;
  /** Run in order inside one draft; one failing step discards them all. */
  readonly steps: readonly EditStep[];
  readonly principal: Principal;
  readonly summary?: string;
  /** Replaces the tool executor, for imports that need their own path rules. An
   *  ApiError it throws reaches the client unchanged. */
  readonly executeTool?: typeof executeOfflineTool;
  /** True once assertAllowedSteps has passed: some of its tools exist only in this service. */
  readonly toolsChecked?: boolean;
  /** True for imports only: their new media comes from a file that was already approved. */
  readonly importsMedia?: boolean;
  /** Whether to take the project from somebody who edits it in the web editor. Undefined where the caller has no such choice. */
  readonly takeover?: boolean;
}

export interface EditResult {
  readonly previousRevision: string;
  readonly revision: string;
  /** False when the steps left the project exactly as it was; nothing is written then. */
  readonly changed: boolean;
  /** Whether each step changed the project, in their order. */
  readonly steps: ReadonlyArray<{ readonly tool: string; readonly changed: boolean }>;
  /** What each tool changed, for people. Empty when nothing changed. */
  readonly changes: ReadonlyArray<{
    readonly tool: string;
    /** Name or id of what it worked on. */
    readonly target: string;
    readonly impact: string;
  }>;
}

interface DraftResult extends EditResult {
  readonly doc: ProjectDoc;
}

/** Begins the owner of every edit lease that this service takes. */
const LEASE_OWNER = 'headless-';

function projectBusy(current?: ProjectEditOwnershipClaim, takeover?: boolean): ApiError {
  if (!current?.actor || !isWebLease(current)) {
    return new ApiError('project_busy', 'Another editor is changing this project. Try again shortly.');
  }
  const { name } = current.actor;
  return new ApiError(
    'project_busy',
    `${name} is editing this project in the web editor. Try again once they are done${
      takeover === undefined ? '.' : ', or send takeover: true to edit it anyway. They then see that it changed.'}`,
    { writer: { name } },
  );
}

export async function requireProject(projectId: string): Promise<OfflineStoredProject> {
  const stored = await loadOfflineStoredProject(projectId);
  if (!stored) throw new ApiError('not_found', `No project ${projectId}.`);
  return stored;
}

/** The stored project, only if it is still at the revision the caller saw. */
export async function requireRevision(
  projectId: string,
  expectedRevision: string,
): Promise<OfflineStoredProject> {
  const stored = await requireProject(projectId);
  if (stored.revision !== expectedRevision) throw staleRevision(expectedRevision, stored.revision);
  return stored;
}

async function claimAtRevision(projectId: string, ownerId: string, expectedRevision: string, takeover?: boolean) {
  await requireRevision(projectId, expectedRevision);
  const claimed = await claimOfflineProjectOwnership(projectId, `${LEASE_OWNER}${ownerId}`, {
    expectedRevision, mayTake: (current) => takeover === true && isWebLease(current),
  });
  if (claimed.status === 'missing') throw new ApiError('not_found', `No project ${projectId}.`);
  if (claimed.status === 'busy') throw projectBusy(claimed.current, takeover);
  if (claimed.status === 'stale') throw staleRevision(expectedRevision, claimed.revision);
  if (claimed.status !== 'claimed') throw projectBusy();
  return claimed;
}

/**
 * End the edits of a service that was killed. Until their leases ran out, their projects would
 * refuse every change. No other service has this library now, so all of them are left over.
 */
export async function releaseInterruptedEdits(): Promise<void> {
  for (const { id } of await listExternalProjects(true)) {
    const lease = parseProjectEditOwnership((await getStoredEntry(projectEditOwnershipKey(id))).value, id);
    if (lease?.ownerId.startsWith(LEASE_OWNER) && lease.leaseExpiresAt > Date.now()) await release(lease);
  }
}

/** Not a reason to fail: a lease that stays runs out by itself. */
async function release(claim: ProjectEditOwnershipClaim): Promise<void> {
  await releaseProjectEditOwnership(claim).catch((error: unknown) => {
    console.error(`[headless] could not end the edit of project ${claim.projectId}:`, error);
  });
}

/** Never merges: the edit runtime would otherwise rebase onto newer changes. */
async function commitAtRevision(
  input: OfflineProjectCommitInput,
): Promise<OfflineProjectCommitResult & { readonly revision: string }> {
  const result = await commitOfflineStoredProject({
    ...input, reconcileLiveDoc: undefined, versionName: 'Before a remote edit',
  });
  if (result.status === 'applied' && result.revision) return { ...result, revision: result.revision };
  if (result.status === 'stale') {
    throw staleRevision(input.expectedRevision, (await requireProject(input.projectId)).revision);
  }
  throw projectBusy();
}

function normalized(doc: ProjectDoc): ProjectDoc {
  const valid = runProjectMigrations(doc)?.doc;
  if (!valid) throw new ApiError('edit_rejected', 'The edit would leave the project invalid.');
  return valid;
}

/** The properties in which two objects differ. An empty list counts as none. */
function changedKeys(before: object, after: object): string[] {
  const old = before as Record<string, unknown>;
  const now = after as Record<string, unknown>;
  const text = (value: unknown) => (Array.isArray(value) && !value.length ? undefined : JSON.stringify(value));
  return Object.keys({ ...old, ...now }).filter((key) => old[key] !== now[key] && text(old[key]) !== text(now[key]));
}

/** What a step did, or null if nothing. Its actions do not tell: many replace the whole project. */
function describeImpact(before: ProjectDoc, after: ProjectDoc): string | null {
  const counts = new Map<string, number>();
  const count = (what: string, more = 1) => {
    if (more) counts.set(what, (counts.get(what) ?? 0) + more);
  };
  const others = new Set(changedKeys({ ...before, timelines: null }, { ...after, timelines: null }));
  const timelines = new Map(before.timelines.map((timeline) => [timeline.id, timeline]));
  for (const { items, selectedId: _id, selectedIds: _ids, ...settings } of after.timelines) {
    const old = timelines.get(settings.id);
    timelines.delete(settings.id);
    if (!old) {
      count('timeline added');
      continue;
    }
    const { items: oldItems, selectedId: _oldId, selectedIds: _oldIds, ...oldSettings } = old;
    for (const key of changedKeys(oldSettings, settings)) others.add(key);
    const clips = new Map(oldItems.map((item) => [item.id, item]));
    for (const item of items) {
      const oldItem = clips.get(item.id);
      clips.delete(item.id);
      if (!oldItem) count('clip added');
      else if (changedKeys(oldItem, item).length) count('clip changed');
    }
    count('clip removed', clips.size);
  }
  count('timeline removed', timelines.size);
  const parts = [...counts].map(([what, number]) => `${number} ${number === 1 ? what : what.replace(' ', 's ')}`);
  if (others.size) parts.push(`${[...others].join(', ')} changed`);
  return parts.join(', ') || null;
}

async function runEdit(input: EditInput, commit: boolean): Promise<DraftResult> {
  const { projectId, expectedRevision } = input;
  let before: ProjectDoc | undefined;
  let draft: ExternalDraftCheckpoint | undefined;
  let committed: string | undefined;
  // The runtime reduces every failure to a message. These say more, and pass it unchanged.
  let failure: unknown;
  const keep = (error: unknown): never => {
    failure = error;
    throw error;
  };
  const persistence: OfflineEditPersistence = {
    ...DEFAULT_PERSISTENCE,
    claimProject: async (id, ownerId) => {
      const claimed = await claimAtRevision(id, ownerId, expectedRevision, input.takeover);
      before = claimed.doc;
      return claimed;
    },
    // Never merge: what is stored meanwhile makes the edit stale. Unlike the merge, this also
    // keeps the timeline that a step opened, so that the next steps work on it.
    reconcile: (session) => ({ status: 'ok', session }),
    // One request, one draft: never adopt or replace a draft another client saved.
    loadCheckpoint: undefined,
    deleteCheckpoint: undefined,
    saveCheckpoint: async ({ checkpoint }) => {
      draft = checkpoint;
      return 'saved';
    },
    commitProject: async (request) => {
      const result = await commitAtRevision({ ...request, expectedRevision, changedBy: actorOf(input.principal) }).catch(keep);
      committed = result.revision;
      return result;
    },
  };
  const runTool = input.executeTool ?? executeOfflineTool;
  const catalogs = await offlineEditorCatalogs();
  const runtime = await OfflineExternalEditRuntime.create(projectId, 'the editor', {
    persistence,
    toolsChecked: input.toolsChecked,
    executeTool: (...call) => runTool(...call).catch((error: unknown) => {
      if (error instanceof ApiError) keep(error);
      throw error;
    }),
  });
  const execute = async (tool: string, args: JsonObject): Promise<unknown> => {
    try {
      return await runtime.execute(tool, args);
    } catch (error) {
      if (failure !== undefined) throw failure;
      // Another editor took the project over, although this draft had claimed it. Never
      // after the commit: a refusal tells the caller that nothing was stored.
      if (committed === undefined && error instanceof ExternalEditorCallError && error.outcome === 'stale') {
        await requireRevision(projectId, expectedRevision);
        throw projectBusy();
      }
      throw error;
    }
  };
  let editSessionId: string | undefined;
  try {
    const begun = await execute('begin_edit_session', {
      clientName: input.principal.name,
      approvalMode: 'auto',
    }) as { editSessionId: string };
    editSessionId = begun.editSessionId;
    const steps: Array<EditResult['steps'][number]> = [];
    const changes: Array<EditResult['changes'][number]> = [];
    let current = before!;
    for (const [index, { tool, args }] of input.steps.entries()) {
      try {
        await execute(tool, { ...args, editSessionId });
        const next = draft?.draftDoc ?? current;
        const impact = describeImpact(current, next);
        steps.push({ tool, changed: impact !== null });
        if (impact !== null) {
          const { target } = draft!.operations.at(-1)!;
          changes.push({ tool, target: target === WHOLE_TIMELINE ? 'timeline' : target, impact });
        }
        current = next;
      } catch (error) {
        if (!(error instanceof ExternalEditorCallError) || storageFailure(error)) throw error;
        throw new ApiError('edit_rejected', clientErrorMessage(error), { step: index, tool });
      }
    }
    const doc = normalized(current);
    assertAllowedSources(before!, doc, { newMedia: input.importsMedia === true, catalogs });
    const drafted = revisionOf(doc);
    const changed = drafted !== expectedRevision;
    if (commit && changed) {
      await execute('review_edit_session', {
        editSessionId,
        ...(input.summary ? { summary: input.summary } : {}),
      });
      editSessionId = undefined;
    }
    return {
      doc,
      previousRevision: expectedRevision,
      revision: committed ?? drafted,
      changed,
      steps,
      changes: changed ? changes : [],
    };
  } finally {
    // Closes the run in the project's activity log; a committed session is already closed.
    if (editSessionId) await runtime.execute('discard_edit_session', { editSessionId }).catch(() => undefined);
    await runtime.dispose();
  }
}

/** Run the steps and commit them together, or change nothing. */
export async function applyEdit(input: EditInput): Promise<EditResult> {
  const { doc: _doc, ...result } = await withProjectLock(
    input.projectId,
    () => runEdit(input, true),
  );
  return result;
}

/** Run the steps without writing, to preview or propose them. */
export function draftEdit(input: EditInput): Promise<DraftResult> {
  return withProjectLock(input.projectId, () => runEdit(input, false));
}

/** Put a whole document in place: a restored version or an approved proposal. */
export function replaceDocument(input: {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly doc: ProjectDoc;
  /** Whose work this is, for the version that keeps the project as it was before. */
  readonly changedBy?: Actor;
  /** Entries for the project store that belong to this change: both are stored, or neither. */
  readonly alongside?: Readonly<Record<string, unknown>>;
}): Promise<Pick<EditResult, 'previousRevision' | 'revision' | 'changed'>> {
  const { projectId, expectedRevision, changedBy, alongside } = input;
  return withProjectLock(projectId, async () => {
    const doc = normalized(input.doc);
    if (revisionOf(doc) === expectedRevision) {
      await requireRevision(projectId, expectedRevision);
      return { previousRevision: expectedRevision, revision: expectedRevision, changed: false };
    }
    const { claim } = await claimAtRevision(projectId, randomUUID(), expectedRevision);
    try {
      const { revision } = await commitAtRevision({
        projectId,
        expectedRevision,
        doc,
        ownership: claim,
        canCommit: () => !isProjectConnected(projectId),
        changedBy,
        alongside,
      });
      return { previousRevision: expectedRevision, revision, changed: true };
    } finally {
      await release(claim);
    }
  });
}
