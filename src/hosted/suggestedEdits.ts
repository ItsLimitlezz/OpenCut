// Edits that somebody's agent suggested. They change nothing until a person decides about them.
import { activeSession } from './activeSession';
import { callOperation, OperationError } from './headlessClient';

export interface SuggestedEdit {
  readonly id: string;
  readonly summary: string;
  readonly createdAt: number;
  /** The person and the key. */
  readonly createdBy: { readonly name: string };
  /** The project has changed since, so it can only be turned down. */
  readonly stale?: true;
}

export interface SuggestedChange { readonly target: string; readonly impact: string }

const FLUSH_MS = 15_000;

export async function listSuggestedEdits(projectId: string): Promise<readonly SuggestedEdit[]> {
  return (await callOperation<{ proposals: SuggestedEdit[] }>('list_proposals', { projectId, status: 'pending' })).proposals;
}

/** What it really does, which is not up to the agent to say. */
export async function changesOf(projectId: string, proposalId: string): Promise<readonly SuggestedChange[]> {
  const { proposal } = await callOperation<{ proposal: { changes: SuggestedChange[] | null } }>('read_proposal', { projectId, proposalId });
  return proposal.changes ?? [];
}

/**
 * The server puts the edit in place, which it does only while no window has the right to save. So this window first
 * saves what it has and gives that right back. The follower of the session then shows what the server has.
 */
export async function acceptSuggestedEdit(projectId: string, proposalId: string): Promise<void> {
  const session = activeSession(projectId);
  if (session && !await session.flush(FLUSH_MS)) {
    throw new OperationError('unsaved', 'The last changes are not on the server yet.');
  }
  const lease = session?.takeLease();
  if (lease) await callOperation('release_writer', lease).catch(() => undefined);
  await callOperation('approve_proposal', { projectId, proposalId });
}

export async function rejectSuggestedEdit(projectId: string, proposalId: string): Promise<void> {
  await callOperation('reject_proposal', { projectId, proposalId });
}
