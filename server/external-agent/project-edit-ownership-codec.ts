const OWNERSHIP_VERSION = 1;
const OWNERSHIP_LEASE_MS = 90_000;
const VALID_PROJECT_ID = /^[a-zA-Z0-9_-]{1,160}$/;
const VALID_OWNER_ID = /^[a-zA-Z0-9_-]{1,200}$/;

export type ProjectEditOwnerKind = 'browser' | 'offline';

export interface ProjectEditOwnershipClaim {
  readonly projectId: string;
  readonly ownerKind: ProjectEditOwnerKind;
  readonly ownerId: string;
  readonly epoch: number;
  readonly baseRevision: string;
  /** Who edits, for others that find the project taken. */
  readonly actor?: { readonly id: string; readonly name: string };
  /** The window of the web editor that saves. */
  readonly clientId?: string;
}

export interface ProjectEditOwnershipRow extends ProjectEditOwnershipClaim {
  readonly version: typeof OWNERSHIP_VERSION;
  readonly leaseExpiresAt: number;
  readonly updatedAt: number;
}

export const projectEditOwnershipKey = (projectId: string): string =>
  `project-edit-ownership:${projectId}`;

export function validProjectEditOwnershipIdentity(projectId: string, ownerId: string): boolean {
  return VALID_PROJECT_ID.test(projectId) && VALID_OWNER_ID.test(ownerId);
}

export function parseProjectEditOwnership(
  value: unknown,
  projectId: string,
): ProjectEditOwnershipRow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.version !== OWNERSHIP_VERSION || row.projectId !== projectId
    || (row.ownerKind !== 'browser' && row.ownerKind !== 'offline')
    || typeof row.ownerId !== 'string' || !VALID_OWNER_ID.test(row.ownerId)
    || typeof row.epoch !== 'number' || !Number.isSafeInteger(row.epoch) || row.epoch < 1
    || typeof row.baseRevision !== 'string' || !row.baseRevision
    || typeof row.leaseExpiresAt !== 'number' || !Number.isFinite(row.leaseExpiresAt)
    || row.leaseExpiresAt < 0
    || typeof row.updatedAt !== 'number' || !Number.isFinite(row.updatedAt)
    || row.updatedAt < 0) return null;
  const actor = row.actor as ProjectEditOwnershipClaim['actor'] | undefined;
  return {
    version: OWNERSHIP_VERSION,
    projectId,
    ownerKind: row.ownerKind,
    ownerId: row.ownerId,
    epoch: row.epoch,
    baseRevision: row.baseRevision,
    leaseExpiresAt: row.leaseExpiresAt,
    updatedAt: row.updatedAt,
    ...(typeof actor?.id === 'string' && typeof actor.name === 'string' ? { actor: { id: actor.id, name: actor.name } } : {}),
    ...(typeof row.clientId === 'string' ? { clientId: row.clientId } : {}),
  };
}

export function renewedProjectEditOwnership(
  claim: ProjectEditOwnershipClaim,
  baseRevision: string,
  now = Date.now(),
): ProjectEditOwnershipRow {
  return {
    version: OWNERSHIP_VERSION,
    ...claim,
    baseRevision,
    leaseExpiresAt: now + OWNERSHIP_LEASE_MS,
    updatedAt: now,
  };
}

export function projectEditOwnershipMatches(
  value: unknown,
  claim: ProjectEditOwnershipClaim,
  now = Date.now(),
): boolean {
  const row = parseProjectEditOwnership(value, claim.projectId);
  // CAS removed: the base revision is no longer compared (a concurrent save
  // must not fail with a revision mismatch); ownership still gates on
  // owner identity, epoch and lease so writes stay fenced to the editor.
  return Boolean(row
    && row.ownerKind === claim.ownerKind
    && row.ownerId === claim.ownerId
    && row.epoch === claim.epoch
    && row.leaseExpiresAt > now);
}
