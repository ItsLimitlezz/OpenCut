// What documents.ts can ask its thread for. Documents travel as JSON text, which costs the sender and the
// receiver less than copying the objects.
import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { revisionOf } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { commitOfflineStoredProject, loadOfflineStoredProject, type OfflineStoredProject } from '../external-agent/offline-project-store.ts';
import {
  parseProjectEditOwnership, type ProjectEditOwnershipClaim, type ProjectEditOwnershipRow,
} from '../external-agent/project-edit-ownership-codec.ts';
import {
  claimOfflineProjectOwnership, projectEditOwnershipKey, projectEditOwnershipMatches,
} from '../external-agent/project-edit-ownership.ts';
import { createExternalProject } from '../external-agent/projects.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { type Actor, ApiError, staleRevision, writerLost } from './contract.ts';
import { dropNewHostPaths, newParts } from './document-parts.ts';
import type { PageArguments } from './schema.ts';
import { listVersionViews, readVersion } from './version-store.ts';

/** The editor saves many times a minute. A version for each would push all older ones out of the history. */
const AUTOMATIC_VERSION_EVERY_MS = 5 * 60_000;

export interface AskService {
  /** Resolves when nothing else in the service writes. The turn ends with the task. */
  turn(): Promise<void>;
  /** Rejects when the caller may not use what is in this part of a document. */
  approval(part: unknown): Promise<void>;
}

/** The last document read or saved: the next save usually changes it, and reading it again takes longer than the rest. */
let latest: OfflineStoredProject | undefined;

async function requireStored(projectId: string): Promise<OfflineStoredProject> {
  const stored = await loadOfflineStoredProject(projectId);
  if (!stored) throw new ApiError('not_found', `No project ${projectId}.`);
  latest = stored;
  return stored;
}

function parseDocument(text: string): ProjectDoc {
  const doc = runProjectMigrations(JSON.parse(text))?.doc;
  if (!doc) {
    throw new ApiError('invalid_request', 'The server cannot read this project document. If the server was just updated, reload the page.');
  }
  return doc;
}

export interface SaveTask {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly doc: string;
  readonly lease: ProjectEditOwnershipClaim;
}

export interface ClaimTask {
  readonly projectId: string;
  readonly ownerId: string;
  readonly clientId: string;
  readonly actor: Actor;
  readonly expectedRevision: string;
  readonly takeover: boolean;
}

/** By project: who saved last, and what. */
const lastSaves = new Map<string, { readonly by?: string; readonly revision: string }>();

const readLease = async (projectId: string) => (await getStoredEntry(projectEditOwnershipKey(projectId))).value;

async function requireLease({ projectId, lease }: SaveTask): Promise<void> {
  if (!projectEditOwnershipMatches(await readLease(projectId), lease)) throw writerLost();
}

export const createDocumentTasks = (service: AskService) => ({
  async open({ projectId }: { readonly projectId: string }) {
    const { doc, revision } = await requireStored(projectId);
    return { doc: JSON.stringify(doc), revision };
  },

  async revision({ projectId }: { readonly projectId: string }) {
    return { revision: (await requireStored(projectId)).revision };
  },

  async claim({ projectId, ownerId, expectedRevision, takeover, actor, clientId }: ClaimTask): Promise<
    { readonly lease: ProjectEditOwnershipRow } | { readonly busy: ProjectEditOwnershipClaim }
  > {
    await service.turn();
    const claimed = await claimOfflineProjectOwnership(projectId, ownerId, {
      expectedRevision, actor, clientId, mayTake: (current) => takeover || current.ownerId === ownerId,
    });
    switch (claimed.status) {
      case 'busy': return { busy: claimed.current };
      case 'stale': throw staleRevision(expectedRevision, claimed.revision);
      case 'missing': throw new ApiError('not_found', `No project ${projectId}.`);
      case 'blocked': throw new ApiError('project_busy', 'A newer version of the editor has this project. Update the server to edit it here.');
      case 'claimed': {
        const lease = parseProjectEditOwnership(await readLease(projectId), projectId);
        if (lease?.epoch !== claimed.claim.epoch) throw writerLost(); // Another process was faster.
        latest = { projectId, doc: claimed.doc, revision: claimed.revision };
        return { lease };
      }
    }
  },

  /** Stores a whole document, only if the lease is still this one and the project still at expectedRevision. */
  async save(task: SaveTask) {
    const { projectId, expectedRevision, lease } = task;
    await requireLease(task);
    const doc = parseDocument(task.doc);
    // The commit makes sure that this is still what the project holds.
    const before = latest?.projectId === projectId && latest.revision === expectedRevision ? latest : await requireStored(projectId);
    dropNewHostPaths(before.doc, doc);
    const revision = revisionOf(doc);
    if (revision === before.revision) return { revision }; // Sent again because the answer got lost, for example.
    if (before.revision !== expectedRevision) throw staleRevision(expectedRevision, before.revision);
    const parts = newParts(before.doc, doc);
    if (parts !== undefined) await service.approval(parts);
    await service.turn();
    // What somebody else left is always worth a version, however new the last one is.
    const last = lastSaves.get(projectId);
    const isOwnWork = last?.revision === expectedRevision && last.by === lease.actor?.id;
    const { status } = await commitOfflineStoredProject({
      projectId, expectedRevision, doc, ownership: lease, canCommit: () => true,
      versionName: 'Before an edit in the web editor', changedBy: lease.actor, automaticVersionEveryMs: isOwnWork ? AUTOMATIC_VERSION_EVERY_MS : 0,
    });
    if (status === 'applied') {
      lastSaves.set(projectId, { by: lease.actor?.id, revision });
      latest = { projectId, doc, revision };
      return { revision };
    }
    await requireLease(task); // Whoever lost it cannot do anything about the revision.
    throw staleRevision(expectedRevision, (await requireStored(projectId)).revision);
  },

  async create({ name, doc: text }: { readonly name: string; readonly doc: string }) {
    const doc = parseDocument(text);
    dropNewHostPaths(undefined, doc);
    await service.approval(doc);
    await service.turn();
    const { id } = await createExternalProject({ name }, undefined, doc);
    return { projectId: id, revision: revisionOf(doc) };
  },

  async readVersion({ projectId, versionId }: { readonly projectId: string; readonly versionId: string }) {
    return { doc: JSON.stringify((await readVersion(projectId, versionId)).doc) };
  },

  async listVersions({ projectId, ...pages }: { readonly projectId: string } & PageArguments) {
    return listVersionViews(projectId, pages);
  },
});

export type DocumentTasks = ReturnType<typeof createDocumentTasks>;
