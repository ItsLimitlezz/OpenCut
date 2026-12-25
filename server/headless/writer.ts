// Who saves a project from the web editor. One window at a time has the project's edit lease, the same one
// that every other edit takes, so nothing else can commit while it lasts. Its epoch grows with every new
// writer: whoever had the project before can never save again with the old one.
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { WriterInfo, WriterLease } from '../../shared/hosted-editor.ts';
import {
  parseProjectEditOwnership, type ProjectEditOwnershipClaim, type ProjectEditOwnershipRow,
} from '../external-agent/project-edit-ownership-codec.ts';
import { projectEditOwnershipKey, renewedProjectEditOwnership } from '../external-agent/project-edit-ownership.ts';
import { getStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { actorOf, ApiError, type Principal, writerLost } from './contract.ts';
import { runDocumentTask } from './documents.ts';
import { withProjectLock } from './lock.ts';

export interface WindowOfProject {
  readonly projectId: string;
  readonly clientId: string;
  readonly principal: Principal;
}

export interface HeldLease extends WindowOfProject {
  readonly epoch: number;
}

const WEB_OWNER = 'web_';

/** Bound to the person as well: knowing the id of somebody's window is not enough to save as them. */
const ownerIdOf = ({ principal, clientId }: Omit<WindowOfProject, 'projectId'>): string => (
  WEB_OWNER + createHash('sha256').update(`${principal.id}\0${clientId}`).digest('hex').slice(0, 32));

export const isWebLease = ({ ownerId }: ProjectEditOwnershipClaim): boolean => ownerId.startsWith(WEB_OWNER);

const isLive = (row: ProjectEditOwnershipRow | null): row is ProjectEditOwnershipRow => (
  row !== null && row.leaseExpiresAt > Date.now());

const leaseOf = ({ projectId, clientId = '', epoch, leaseExpiresAt }: ProjectEditOwnershipRow): WriterLease => (
  { projectId, clientId, epoch, expiresAt: leaseExpiresAt });

/** What the lease in the store must match for this window to save. */
const claimOf = ({ projectId, epoch, ...window }: HeldLease): ProjectEditOwnershipClaim => ({
  projectId,
  ownerKind: 'offline',
  ownerId: ownerIdOf(window),
  epoch,
  baseRevision: '',
  actor: actorOf(window.principal),
  clientId: window.clientId,
});

export function writerInfo({ actor, clientId }: ProjectEditOwnershipClaim, principal: Principal): WriterInfo {
  return { name: actor?.name ?? 'Another program', isYou: actor?.id === principal.id, ...(clientId ? { clientId } : {}) };
}

async function leaseRow(projectId: string): Promise<ProjectEditOwnershipRow | null> {
  return parseProjectEditOwnership((await getStoredEntry(projectEditOwnershipKey(projectId))).value, projectId);
}

export async function writerOf(projectId: string, principal: Principal): Promise<WriterInfo | null> {
  const row = await leaseRow(projectId);
  return isLive(row) ? writerInfo(row, principal) : null;
}

/** Waits for a running edit of this service, which has the lease only for a moment. */
export function claimWriter({ projectId, clientId, principal, expectedRevision, takeover = false }: WindowOfProject & {
  readonly expectedRevision: string;
  readonly takeover?: boolean;
}): Promise<WriterLease> {
  return withProjectLock(projectId, async () => {
    const claimed = await runDocumentTask('claim', {
      projectId, ownerId: ownerIdOf({ principal, clientId }), expectedRevision, takeover, actor: actorOf(principal), clientId,
    });
    if ('lease' in claimed) return leaseOf(claimed.lease);
    const writer = writerInfo(claimed.busy, principal);
    throw new ApiError(
      'writer_active',
      `${writer.isYou ? 'You are' : `${writer.name} is`} editing this project in another place. Send takeover: true to edit it here instead.`,
      { writer },
    );
  });
}

/** Changes the lease of a window, if it is still this one. Touches nothing else, because the project may be large. */
async function changeLease(
  held: HeldLease,
  change: (row: ProjectEditOwnershipRow) => ProjectEditOwnershipRow | null,
): Promise<ProjectEditOwnershipRow | null> {
  const key = projectEditOwnershipKey(held.projectId);
  const { ownerId } = claimOf(held);
  return withAtomicProjectStore((store) => {
    const row = parseProjectEditOwnership(store.readEntry(key).value, held.projectId);
    const changed = row?.ownerId === ownerId && row.epoch === held.epoch ? change(row) : null;
    if (changed) store.writeEntry(key, changed);
    return changed;
  });
}

/** Also brings back a lease that ran out while the machine slept, as long as nobody else has edited since. */
export async function renewWriter(held: HeldLease): Promise<WriterLease> {
  const row = await changeLease(held, (current) => (
    current.leaseExpiresAt ? renewedProjectEditOwnership(claimOnly(current), current.baseRevision) : null));
  if (!row) throw writerLost();
  return leaseOf(row);
}

function claimOnly({ version: _version, leaseExpiresAt: _expires, updatedAt: _updated, ...claim }: ProjectEditOwnershipRow): ProjectEditOwnershipClaim {
  return claim;
}

export async function releaseWriter(held: HeldLease): Promise<{ readonly released: boolean }> {
  const row = await changeLease(held, (current) => (isLive(current) ? { ...current, leaseExpiresAt: 0, updatedAt: Date.now() } : null));
  return { released: row !== null };
}

/** `approve` rejects when the person may not use what a new part of the document holds. */
export function saveDocument(held: HeldLease, expectedRevision: string, doc: object, approve: (part: unknown) => Promise<void>): Promise<{ readonly revision: string }> {
  const { projectId } = held;
  return withProjectLock(projectId, () => runDocumentTask(
    'save', { projectId, expectedRevision, doc: JSON.stringify(doc), lease: claimOf(held) }, approve,
  ));
}

const POLL_MS = 400;

/** By project: the revision that belongs to the last commit named in its lease. */
const revisions = new Map<string, { readonly base: string | undefined; readonly revision: string }>();

/** Reads the project itself only when it changed. A lease from before an update may name a revision that is no longer right. */
async function currentRevision(projectId: string, row: ProjectEditOwnershipRow | null): Promise<string> {
  const base = row?.baseRevision;
  const known = revisions.get(projectId);
  if (known && known.base === base) return known.revision;
  const { revision } = await runDocumentTask('revision', { projectId });
  // Otherwise a commit may have come in between, and this would be remembered for the wrong one.
  if ((await leaseRow(projectId))?.updatedAt === row?.updatedAt) revisions.set(projectId, { base, revision });
  return revision;
}

/**
 * Resolves when the revision or the writer differs from what the caller knows, or after waitMs. Asks the store,
 * because another process may have changed it. The epoch is 0 while nobody edits.
 */
export async function watchProject({ projectId, principal, afterRevision, writerEpoch, waitMs, signal }: {
  readonly projectId: string;
  readonly principal: Principal;
  readonly afterRevision: string;
  readonly writerEpoch?: number;
  readonly waitMs: number;
  readonly signal: AbortSignal;
}): Promise<{ readonly revision: string; readonly writer: WriterInfo | null; readonly writerEpoch: number }> {
  const end = Date.now() + waitMs;
  for (;;) {
    const row = await leaseRow(projectId);
    const revision = row?.baseRevision === afterRevision ? afterRevision : await currentRevision(projectId, row);
    const live = isLive(row) ? row : null;
    const epoch = live?.epoch ?? 0;
    const rest = end - Date.now();
    if (revision !== afterRevision || (writerEpoch !== undefined && writerEpoch !== epoch) || rest <= 0 || signal.aborted) {
      return { revision, writer: live && writerInfo(live, principal), writerEpoch: epoch };
    }
    await setTimeout(Math.min(POLL_MS, rest), undefined, { signal }).catch(() => undefined);
  }
}
