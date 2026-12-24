import { runProjectMigrations } from '../../src/persist/migrations/index.ts';
import { revisionOf } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import {
  withAtomicProjectStore,
  type AtomicProjectStore,
  type StoredEntryValue,
} from '../plugins/project-store.ts';
import {
  parseProjectEditOwnership,
  projectEditOwnershipKey,
  renewedProjectEditOwnership,
  validProjectEditOwnershipIdentity,
  type ProjectEditOwnershipClaim,
  type ProjectEditOwnershipRow,
} from './project-edit-ownership-codec.ts';
export {
  projectEditOwnershipKey,
  projectEditOwnershipMatches,
  renewedProjectEditOwnership,
} from './project-edit-ownership-codec.ts';
export type { ProjectEditOwnershipClaim } from './project-edit-ownership-codec.ts';


export type BrowserOwnershipClaimResult =
  | { status: 'claimed'; claim: ProjectEditOwnershipClaim }
  | { status: 'stale'; currentRevision?: string }
  | { status: 'blocked' };

export type OfflineOwnershipClaimResult =
  | { status: 'claimed'; claim: ProjectEditOwnershipClaim; doc: ProjectDoc; revision: string }
  | { status: 'busy'; current: ProjectEditOwnershipRow }
  | { status: 'stale'; revision: string }
  | { status: 'missing' | 'blocked' };

export interface OfflineOwnershipClaimOptions extends Pick<ProjectEditOwnershipClaim, 'actor' | 'clientId'> {
  /** Claim only at this revision. Otherwise nobody loses the project. */
  readonly expectedRevision?: string;
  /** Whether a lease that has not run out may be taken away. By default none may. */
  readonly mayTake?: (current: ProjectEditOwnershipRow) => boolean;
}

export type OwnershipRenewResult =
  | { status: 'renewed'; claim: ProjectEditOwnershipClaim; doc: ProjectDoc }
  | { status: 'stale' | 'blocked' };


function normalizedProject(value: unknown): ProjectDoc | null {
  return runProjectMigrations(value)?.doc ?? null;
}


function ownershipCompatibility(entry: StoredEntryValue, projectId: string): 'absent' | 'current' | 'blocked' {
  if (!entry.found) return 'absent';
  return parseProjectEditOwnership(entry.value, projectId) ? 'current' : 'blocked';
}


function storedProject(
  store: AtomicProjectStore,
  projectId: string,
): { doc: ProjectDoc; revision: string } | null {
  const entry = store.readEntry(`project:${projectId}`);
  const doc = entry.found ? normalizedProject(entry.value) : null;
  return doc ? { doc, revision: revisionOf(doc) } : null;
}

export async function claimBrowserProjectOwnership(
  projectId: string,
  ownerId: string,
  expectedRevision: string,
  _allowExistingBrowserOwner = false,
): Promise<BrowserOwnershipClaimResult> {
  if (!validProjectEditOwnershipIdentity(projectId, ownerId) || !expectedRevision) {
    return { status: 'blocked' };
  }
  return withAtomicProjectStore((store) => {
    const project = storedProject(store, projectId);
    if (!project || project.revision !== expectedRevision) {
      return { status: 'stale', currentRevision: project?.revision };
    }
    const entry = store.readEntry(projectEditOwnershipKey(projectId));
    const compatibility = ownershipCompatibility(entry, projectId);
    if (compatibility === 'blocked') return { status: 'blocked' };
    const current = compatibility === 'current' ? parseProjectEditOwnership(entry.value, projectId)! : null;
    const sameOwner = current?.ownerKind === 'browser'
      && current.ownerId === ownerId
      && current.leaseExpiresAt > Date.now();
    // A browser window that already owns this project (the same ownerId, still a
    // live lease) may re-claim it even without its in-memory capability. In
    // normal single-window use the bridge occasionally tears down and reconnects
    // with the same editor id but no capability; blocking that re-claim produced
    // a spurious 409 that flashed "close the other window" during routine use.
    // Genuine anti-spoof is enforced at the registration-route capability layer
    // (broker capabilityMatches / the route's renewing check), so this claim
    // gate only needs to fence cross-layer writes, not same-owner recovery.
    // A genuinely DIFFERENT browser window that holds the expected revision also
    // takes over from a previously registered browser window. Single-window
    // desktop users never open the same project in two windows, so there is no
    // cross-browser exclusivity to enforce. We still refuse to steal from a live
    // OFFLINE writer (external MCP / a serialized offline commit) or an
    // epoch-pinned owner, so the browser cannot clobber a non-browser write in
    // flight. Lost-update protection additionally holds via the CAS revision
    // match in createProjectDocumentStoreOperation.
    if (current && current.leaseExpiresAt > Date.now() && current.ownerKind !== 'browser') {
      return { status: 'blocked' };
    }
    if (current && current.epoch === Number.MAX_SAFE_INTEGER) return { status: 'blocked' };
    const claim: ProjectEditOwnershipClaim = {
      projectId,
      ownerKind: 'browser',
      ownerId,
      epoch: sameOwner ? current.epoch : (current?.epoch ?? 0) + 1,
      baseRevision: expectedRevision,
    };
    store.writeEntry(projectEditOwnershipKey(projectId), renewedProjectEditOwnership(claim, expectedRevision));
    return { status: 'claimed', claim };
  });
}

export async function claimOfflineProjectOwnership(
  projectId: string,
  ownerId: string,
  { expectedRevision, mayTake, ...who }: OfflineOwnershipClaimOptions = {},
): Promise<OfflineOwnershipClaimResult> {
  if (!validProjectEditOwnershipIdentity(projectId, ownerId)) {
    return { status: 'blocked' };
  }
  return withAtomicProjectStore((store) => {
    const project = storedProject(store, projectId);
    if (!project) return { status: 'missing' };
    const entry = store.readEntry(projectEditOwnershipKey(projectId));
    const compatibility = ownershipCompatibility(entry, projectId);
    if (compatibility === 'blocked') return { status: 'blocked' };
    const current = compatibility === 'current' ? parseProjectEditOwnership(entry.value, projectId)! : null;
    if (current && current.leaseExpiresAt > Date.now() && !mayTake?.(current)) return { status: 'busy', current };
    if (expectedRevision !== undefined && project.revision !== expectedRevision) {
      return { status: 'stale', revision: project.revision };
    }
    if (current?.epoch === Number.MAX_SAFE_INTEGER) return { status: 'blocked' };
    const claim: ProjectEditOwnershipClaim = {
      projectId,
      ownerKind: 'offline',
      ownerId,
      epoch: (current?.epoch ?? 0) + 1,
      baseRevision: project.revision,
      ...who,
    };
    store.writeEntry(projectEditOwnershipKey(projectId), renewedProjectEditOwnership(claim, project.revision));
    return { status: 'claimed', claim, ...project };
  });
}

export async function renewProjectEditOwnership(
  claim: ProjectEditOwnershipClaim,
  _baseRevision = claim.baseRevision,
): Promise<OwnershipRenewResult> {
  return withAtomicProjectStore((store) => {
    const ownership = store.readEntry(projectEditOwnershipKey(claim.projectId));
    if (ownershipCompatibility(ownership, claim.projectId) === 'blocked') return { status: 'blocked' };
    const current = parseProjectEditOwnership(ownership.value, claim.projectId);
    if (!current
      || current.ownerKind !== claim.ownerKind
      || current.ownerId !== claim.ownerId
      || current.epoch !== claim.epoch) return { status: 'stale' };
    const project = storedProject(store, claim.projectId);
    // Renewal is a lease refresh for a still-owning transport, not a content
    // compare-and-swap. A different owner/epoch (a real takeover) is rejected
    // above, and an expired lease is only revivable while this exact owner is
    // still recorded — once anyone else claims, epoch/owner differ. The stored
    // project may have moved (for example the editor persisted a selection or
    // another revision change); the caller decides whether that content drift
    // can be merged or must be treated as a conflict. Returning the current
    // document and revision lets the offline runtime reconcile against what is
    // actually stored instead of killing the edit session.
    if (!project) return { status: 'stale' };
    const renewed = { ...claim, baseRevision: project.revision };
    store.writeEntry(
      projectEditOwnershipKey(claim.projectId),
      renewedProjectEditOwnership(renewed, project.revision),
    );
    return { status: 'renewed', claim: renewed, doc: project.doc };
  });
}

export async function releaseProjectEditOwnership(claim: ProjectEditOwnershipClaim): Promise<void> {
  await withAtomicProjectStore((store) => {
    const key = projectEditOwnershipKey(claim.projectId);
    const entry = store.readEntry(key);
    const current = parseProjectEditOwnership(entry.value, claim.projectId);
    if (!current
      || current.ownerKind !== claim.ownerKind
      || current.ownerId !== claim.ownerId
      || current.epoch !== claim.epoch) return;
    store.writeEntry(key, {
      ...renewedProjectEditOwnership(current, current.baseRevision),
      leaseExpiresAt: 0,
    });
  });
}
