// Edits that wait for a decision. A proposal keeps the exact document its steps
// produced, so what a reviewer approves is what they were shown, never a second run.
import { randomUUID } from 'node:crypto';
import { revisionOf } from '../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { deleteStoredEntry, getStoredEntry } from '../plugins/project-store.ts';
import { announceChange, assertSameRequest, countPending, requestIdOf, type ToolCall, waitForChange } from './agent-requests.ts';
import { type Actor, actorOf, ApiError, type JsonObject, type Principal } from './contract.ts';
import { assertAllowedSteps, executeEditTool } from './edit-tools.ts';
import { withLock } from './lock.ts';
import { requireKeyOfRun } from './machine-keys.ts';
import { recordStore, type StoredRecord } from './records.ts';
import { type TimelineArguments, timelineView } from './timeline-view.ts';
import { draftEdit, type EditResult, type EditStep, replaceDocument, requireProject } from './transaction.ts';

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** Has the ids of the run and its tool call if an agent run proposed it. */
export interface Proposal extends StoredRecord, Partial<ToolCall> {
  readonly status: ProposalStatus;
  readonly summary: string;
  readonly createdBy: Actor;
  /** Revision the edit was made from; approval needs the project to be there still. */
  readonly baseRevision: string;
  /** Revision of the project once the edit is in place. */
  readonly resultRevision: string;
  readonly decidedAt?: number;
  readonly decidedBy?: Actor;
  readonly reason?: string;
}

type Decision = Pick<Proposal, 'status' | 'decidedAt' | 'decidedBy' | 'reason'>;

const MAX_PENDING = 50;
const KEEP_DECIDED = 200;

const proposals = recordStore<Proposal>('proposals', (value) => {
  const texts = [value.summary, value.baseRevision, value.resultRevision];
  const isUsable = texts.every((text) => typeof text === 'string')
    && Number.isFinite(value.createdAt)
    && PROPOSAL_STATUSES.includes(value.status as ProposalStatus)
    && (value.status === 'pending' || Number.isFinite(value.decidedAt));
  return isUsable ? value as unknown as Proposal : null;
});

interface ProposalContent extends StoredRecord {
  readonly edits: readonly EditStep[];
  readonly changes: EditResult['changes'];
  /** The project as it would be after approval. Only while the proposal is pending. */
  readonly doc?: ProjectDoc;
}

/** What each proposal is about, under the proposal's id. Not in the proposal itself: a
 *  list would then load the contents of all of them, which can exhaust the memory. */
const contents = recordStore<ProposalContent>('proposal-contents', (value) => (
  Array.isArray(value.edits) && Array.isArray(value.changes) ? value as unknown as ProposalContent : null
));

/** Where the project store has the approval of a proposal, from the change of the project until settle(). */
const approvalKey = ({ projectId, id }: Proposal) => `headless-approval:${projectId}:${id}`;

const notTidied = (error: unknown) => console.error('[headless] could not tidy up old proposals:', error);

/** Remove the document of a decided proposal, which nobody needs any more. */
async function dropDocument({ projectId, id }: Proposal): Promise<void> {
  const content = await contents.read(projectId, id);
  if (content?.doc) await contents.write({ ...content, doc: undefined });
}

/** Store a decision. The document stays until then: without it, a pending proposal cannot be read. */
async function decide(proposal: Proposal, decision: Decision): Promise<Proposal> {
  const decided: Proposal = { ...proposal, ...decision };
  await proposals.write(decided);
  await dropDocument(decided).catch(notTidied);
  return decided;
}

/**
 * The proposal as it really is. An approved edit and its approval are stored together in
 * the project store, but the proposal is a file. If the service stops between the two or the
 * disk is full, the file follows here, the next time somebody looks at the proposal.
 */
async function settle(proposal: Proposal): Promise<Proposal> {
  if (proposal.status !== 'pending') return proposal;
  const key = approvalKey(proposal);
  const { found, value } = await getStoredEntry(key);
  // Not approved, or somebody else has just done the rest.
  if (!found) return await proposals.read(proposal.projectId, proposal.id) ?? proposal;
  const approval = value as Decision;
  try {
    await decide(proposal, approval);
    await deleteStoredEntry(key);
  } catch (error) {
    console.error(`[headless] could not store the approval of proposal ${proposal.id}:`, error);
  }
  return { ...proposal, ...approval };
}

export async function findProposal(projectId: string, id: string): Promise<Proposal | undefined> {
  const proposal = await proposals.read(projectId, id);
  return proposal ? settle(proposal) : undefined;
}

async function requireProposal(projectId: string, id: string): Promise<Proposal> {
  const proposal = await findProposal(projectId, id);
  if (!proposal) throw new ApiError('not_found', `No proposal ${id} in this project.`);
  return proposal;
}

async function proposalsOf(projectId: string): Promise<Proposal[]> {
  return Promise.all((await proposals.list(projectId)).map(settle));
}

/** The project as it would be after approval, if it still is what the edit produced. */
function resultOf({ resultRevision }: Proposal, content: ProposalContent | null): ProjectDoc {
  if (content?.doc && revisionOf(content.doc) === resultRevision) return content.doc;
  throw new ApiError('conflict', 'The stored result of this proposal is damaged. Reject it and propose the edit again.');
}

/** Run `work` alone on this proposal, so that one of two decisions wins. */
function withProposal<T>(projectId: string, id: string, work: (proposal: Proposal) => Promise<T>): Promise<T> {
  return withLock(`proposal:${id}`, async () => work(await requireProposal(projectId, id)));
}

const isStale = ({ status, baseRevision }: Proposal, currentRevision?: string) => (
  status === 'pending' && currentRevision !== baseRevision
);

export type ShownProposal = Proposal & JsonObject & { readonly stale?: true };

/** What lists and decisions return. `currentRevision` is only needed for a pending one. */
const overview = (proposal: Proposal, currentRevision?: string): ShownProposal => (
  { ...proposal, ...(isStale(proposal, currentRevision) ? { stale: true } : {}) }
);

/** Store a new proposal if there is room, and forget the oldest decisions. */
async function store(proposal: Proposal, content: ProposalContent): Promise<void> {
  const { projectId } = proposal;
  await withLock(`proposals:${projectId}`, async () => {
    const existing = await proposalsOf(projectId);
    const decided = existing.filter(({ status }) => status !== 'pending');
    if (existing.length - decided.length >= MAX_PENDING) {
      throw new ApiError('conflict', `This project already has ${MAX_PENDING} pending proposals. Approve or reject some first.`);
    }
    await contents.write(content);
    await proposals.write(proposal);
    decided.sort((left, right) => right.decidedAt! - left.decidedAt!);
    for (const { id } of decided.slice(KEEP_DECIDED)) {
      await proposals.remove(projectId, id).then(() => contents.remove(projectId, id)).catch(notTidied);
    }
  });
}

/** Drop what a killed service stored of a proposal before the proposal itself, or left after a decision. */
export async function recoverProposals(): Promise<void> {
  for (const projectId of await contents.projectIds()) {
    const known = await proposals.ids(projectId);
    for (const id of await contents.ids(projectId)) {
      if (!known.includes(id)) await contents.remove(projectId, id).catch(notTidied);
    }
    for (const proposal of await proposals.list(projectId)) {
      if (proposal.status !== 'pending') await dropDocument(proposal).catch(notTidied);
    }
  }
}

/**
 * Store an edit for review, without changing the project. With `origin`, repeating the call returns
 * the proposal that this tool call made before, whatever has become of it.
 */
export async function createProposal({ projectId, expectedRevision, edits, summary, principal, origin }: {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly edits: readonly EditStep[];
  readonly summary: string;
  readonly principal: Principal;
  readonly origin?: ToolCall;
}): Promise<ShownProposal> {
  assertAllowedSteps(edits);
  const id = origin ? requestIdOf('edit', projectId, origin) : randomUUID();
  return withLock(`proposal:${id}`, async () => {
    const existing = origin && await findProposal(projectId, id);
    if (existing) {
      const content = await contents.read(projectId, id);
      assertSameRequest([existing.baseRevision, existing.summary, content?.edits], [expectedRevision, summary, edits]);
      return overview(existing, (await requireProject(projectId)).revision);
    }
    const draft = await draftEdit({
      projectId, expectedRevision, steps: edits, principal, toolsChecked: true, executeTool: executeEditTool,
    });
    if (!draft.changed) throw new ApiError('invalid_request', 'These edits change nothing, so there is nothing to review.');
    const record: StoredRecord = { id, projectId, createdAt: Date.now() };
    const proposal: Proposal = {
      ...record,
      ...(origin ? { runId: origin.runId, toolCallId: origin.toolCallId } : {}),
      status: 'pending',
      summary,
      createdBy: actorOf(principal),
      baseRevision: expectedRevision,
      resultRevision: draft.revision,
    };
    await store(proposal, { ...record, edits, changes: draft.changes, doc: draft.doc });
    return overview(proposal, expectedRevision);
  });
}

export const countPendingProposals = (projectIds: readonly string[]) => countPending(proposals, projectIds);

/** Newest first. */
export async function listProposals(projectId: string): Promise<ShownProposal[]> {
  const listed = await proposalsOf(projectId);
  const { revision } = await requireProject(projectId);
  // An approval since the first look changes the project too, but its proposal is not stale.
  const all = await Promise.all(listed.map((proposal) => (
    isStale(proposal, revision) ? requireProposal(projectId, proposal.id) : proposal
  )));
  return all.map((proposal) => overview(proposal, revision));
}

/** What a proposal would change, or null if that is damaged. */
export async function proposalChanges(projectId: string, id: string): Promise<EditResult['changes'] | null> {
  return (await contents.read(projectId, id))?.changes ?? null;
}

/** In turn with decisions, which remove the document. */
export function readProposal(projectId: string, id: string, view: TimelineArguments): Promise<JsonObject> {
  return withProposal(projectId, id, async (proposal) => {
    const { revision } = await requireProject(projectId);
    const content = await contents.read(projectId, id);
    return {
      proposal: { ...overview(proposal, revision), edits: content?.edits ?? null, changes: content?.changes ?? null },
      preview: proposal.status === 'pending' ? timelineView(resultOf(proposal, content), view) : null,
    };
  });
}

/** Put the edit in place. Approving again gives the same answer and changes nothing. */
export function approveProposal(projectId: string, id: string, principal: Principal): Promise<{
  readonly proposal: ShownProposal;
  readonly previousRevision: string;
  readonly revision: string;
  readonly changed: true;
}> {
  return withProposal(projectId, id, async (proposal) => {
    if (proposal.status === 'rejected') throw new ApiError('conflict', 'This proposal was already rejected.');
    const { baseRevision, resultRevision } = proposal;
    if (proposal.status === 'pending') {
      if (proposal.runId) await requireKeyOfRun(proposal.createdBy.id, 'propose', 'edit');
      const doc = resultOf(proposal, await contents.read(projectId, id));
      const approval: Decision = { status: 'approved', decidedAt: Date.now(), decidedBy: actorOf(principal) };
      await replaceDocument({
        projectId, expectedRevision: baseRevision, doc, changedBy: proposal.createdBy, alongside: { [approvalKey(proposal)]: approval },
      });
    }
    const decided = await settle(proposal);
    announceChange(id);
    return { proposal: overview(decided), previousRevision: baseRevision, revision: resultRevision, changed: true };
  });
}

export function rejectProposal(projectId: string, id: string, principal: Principal, reason?: string): Promise<ShownProposal> {
  return withProposal(projectId, id, async (proposal) => {
    if (proposal.status === 'approved') throw new ApiError('conflict', 'This proposal was already approved.');
    if (proposal.status === 'rejected') return overview(proposal);
    const rejected = await decide(proposal, {
      status: 'rejected', decidedAt: Date.now(), decidedBy: actorOf(principal), ...(reason ? { reason } : {}),
    });
    announceChange(id);
    return overview(rejected);
  });
}

/** Resolves once somebody has decided. A stale proposal stays pending until it is rejected. */
export function waitForProposal(projectId: string, id: string, signal: AbortSignal): Promise<Proposal> {
  return waitForChange(id, () => requireProposal(projectId, id), ({ status }) => status !== 'pending', signal);
}
