// Edits that wait for a decision. A proposal keeps the exact document its steps
// produced, so what a reviewer approves is what they were shown, never a second run.
import { randomUUID } from 'node:crypto';
import { revisionOf } from '../../../src/agent/external-edit-session.ts';
import type { ProjectDoc } from '../../../src/editor/types.ts';
import { deleteStoredEntry, getStoredEntry } from '../../plugins/project-store.ts';
import { type Actor, actorOf, ApiError, defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { assertAllowedSteps, EDIT_STEPS, executeEditTool } from '../edit-tools.ts';
import { withLock } from '../lock.ts';
import { recordStore, type StoredRecord } from '../records.ts';
import { EXPECTED_REVISION, PAGE, page, type PageArguments, PROJECT_ID, recordId } from '../schema.ts';
import { TIMELINE_PROPERTIES, type TimelineArguments, timelineView } from '../timeline-view.ts';
import { draftEdit, type EditResult, type EditStep, replaceDocument, requireProject } from '../transaction.ts';

const STATUSES = ['pending', 'approved', 'rejected'] as const;
type Status = (typeof STATUSES)[number];

interface Proposal extends StoredRecord {
  readonly status: Status;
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

interface OneProposal {
  readonly projectId: string;
  readonly proposalId: string;
}

const MAX_PENDING = 50;
const KEEP_DECIDED = 200;

const proposals = recordStore<Proposal>('proposals', (value) => {
  const texts = [value.summary, value.baseRevision, value.resultRevision];
  const isUsable = texts.every((text) => typeof text === 'string')
    && Number.isFinite(value.createdAt)
    && STATUSES.includes(value.status as Status)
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

const PROPOSAL_ID = recordId('Proposal id from propose_edit or list_proposals.');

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

async function requireProposal({ projectId, proposalId }: OneProposal): Promise<Proposal> {
  const proposal = await proposals.read(projectId, proposalId);
  if (!proposal) throw new ApiError('not_found', `No proposal ${proposalId} in this project.`);
  return settle(proposal);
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
function withProposal(target: OneProposal, work: (proposal: Proposal) => Promise<JsonObject>): Promise<JsonObject> {
  return withLock(`proposal:${target.proposalId}`, async () => work(await requireProposal(target)));
}

const isStale = ({ status, baseRevision }: Proposal, currentRevision?: string) => (
  status === 'pending' && currentRevision !== baseRevision
);

/** What lists and decisions return. `currentRevision` is only needed for a pending one. */
const overview = (proposal: Proposal, currentRevision?: string): JsonObject => (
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

export const proposalOperations: readonly Operation[] = [
  defineOperation<{ projectId: string; expectedRevision: string; edits: readonly EditStep[]; summary: string }>({
    name: 'propose_edit',
    description: 'Submit an edit for review. It takes the same edits as apply_edit but does not change the project until someone approves it with approve_proposal.',
    scope: 'propose',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        expectedRevision: EXPECTED_REVISION,
        edits: EDIT_STEPS,
        summary: { type: 'string', pattern: '\\S', maxLength: 2000, description: 'What the edit does and why, for the reviewer.' },
      },
      required: ['projectId', 'expectedRevision', 'edits', 'summary'],
      additionalProperties: false,
    },
    async run({ projectId, expectedRevision, edits, summary }, { principal }) {
      assertAllowedSteps(edits);
      const draft = await draftEdit({
        projectId, expectedRevision, steps: edits, principal, toolsChecked: true, executeTool: executeEditTool,
      });
      if (!draft.changed) throw new ApiError('invalid_request', 'These edits change nothing, so there is nothing to review.');
      const record: StoredRecord = { id: randomUUID(), projectId, createdAt: Date.now() };
      const proposal: Proposal = {
        ...record,
        status: 'pending',
        summary,
        createdBy: actorOf(principal),
        baseRevision: expectedRevision,
        resultRevision: draft.revision,
      };
      await store(proposal, { ...record, edits, changes: draft.changes, doc: draft.doc });
      return { proposal: overview(proposal, expectedRevision) };
    },
  }),
  defineOperation<{ projectId: string; status?: Status } & PageArguments>({
    name: 'list_proposals',
    description: 'List the proposed edits of a project, newest first. stale: true marks a pending one that can no longer be approved because the project has changed since.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        status: { type: 'string', enum: [...STATUSES], description: 'Only proposals with this status.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, status, ...range }) {
      const listed = await proposalsOf(projectId);
      const { revision } = await requireProject(projectId);
      // An approval since the first look changes the project too, but its proposal is not stale.
      const all = await Promise.all(listed.map((proposal) => (
        isStale(proposal, revision) ? requireProposal({ projectId, proposalId: proposal.id }) : proposal
      )));
      const { entries, nextOffset } = page(all.filter((proposal) => !status || proposal.status === status), range);
      return { projectId, proposals: entries.map((proposal) => overview(proposal, revision)), nextOffset };
    },
  }),
  defineOperation<OneProposal & TimelineArguments>({
    name: 'read_proposal',
    description: 'Read a proposed edit: its steps, its changes and, while it is pending, a preview of the timeline as it would be after approval.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, proposalId: PROPOSAL_ID, ...TIMELINE_PROPERTIES },
      required: ['projectId', 'proposalId'],
      additionalProperties: false,
    },
    // In turn with decisions, which remove the document.
    run: (args) => withProposal(args, async (proposal) => {
      const { projectId, proposalId } = args;
      const { revision } = await requireProject(projectId);
      const content = await contents.read(projectId, proposalId);
      return {
        proposal: { ...overview(proposal, revision), edits: content?.edits ?? null, changes: content?.changes ?? null },
        preview: proposal.status === 'pending' ? timelineView(resultOf(proposal, content), args) : null,
      };
    }),
  }),
  defineOperation<OneProposal>({
    name: 'approve_proposal',
    description: 'Put a proposed edit in place exactly as it was previewed. If the project has changed since the proposal was made, this fails with stale_revision and the proposal stays pending.',
    scope: 'review',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, proposalId: PROPOSAL_ID },
      required: ['projectId', 'proposalId'],
      additionalProperties: false,
    },
    run: (args, { principal }) => withProposal(args, async (proposal) => {
      if (proposal.status === 'rejected') throw new ApiError('conflict', 'This proposal was already rejected.');
      const { id, projectId, baseRevision, resultRevision } = proposal;
      if (proposal.status === 'pending') {
        const doc = resultOf(proposal, await contents.read(projectId, id));
        const approval: Decision = { status: 'approved', decidedAt: Date.now(), decidedBy: actorOf(principal) };
        await replaceDocument({
          projectId, expectedRevision: baseRevision, doc, alongside: { [approvalKey(proposal)]: approval },
        });
      }
      return {
        proposal: overview(await settle(proposal)),
        previousRevision: baseRevision,
        revision: resultRevision,
        changed: true,
      };
    }),
  }),
  defineOperation<OneProposal & { reason?: string }>({
    name: 'reject_proposal',
    description: 'Turn down a proposed edit. The project does not change, and the proposal can no longer be approved.',
    scope: 'review',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        proposalId: PROPOSAL_ID,
        reason: { type: 'string', maxLength: 2000, description: 'Why, for whoever proposed it.' },
      },
      required: ['projectId', 'proposalId'],
      additionalProperties: false,
    },
    run: ({ reason, ...target }, { principal }) => withProposal(target, async (proposal) => {
      if (proposal.status === 'approved') throw new ApiError('conflict', 'This proposal was already approved.');
      if (proposal.status === 'rejected') return { proposal: overview(proposal) };
      const rejection: Decision = { status: 'rejected', decidedAt: Date.now(), decidedBy: actorOf(principal), ...(reason ? { reason } : {}) };
      return { proposal: overview(await decide(proposal, rejection)) };
    }),
  }),
];
