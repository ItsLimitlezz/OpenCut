// Edits that wait for a decision. The work itself is in ../proposals.ts.
import { defineOperation, type Operation } from '../contract.ts';
import { EDIT_STEPS } from '../edit-tools.ts';
import {
  approveProposal, createProposal, listProposals, PROPOSAL_STATUSES, type ProposalStatus, readProposal, rejectProposal,
} from '../proposals.ts';
import { EXPECTED_REVISION, PAGE, page, type PageArguments, PROJECT_ID, recordId } from '../schema.ts';
import { TIMELINE_PROPERTIES, type TimelineArguments } from '../timeline-view.ts';
import type { EditStep } from '../transaction.ts';

interface OneProposal {
  readonly projectId: string;
  readonly proposalId: string;
}

const PROPOSAL_ID = recordId('Proposal id from propose_edit or list_proposals.');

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
    async run(proposed, { principal }) {
      return { proposal: await createProposal({ ...proposed, principal }) };
    },
  }),
  defineOperation<{ projectId: string; status?: ProposalStatus } & PageArguments>({
    name: 'list_proposals',
    description: 'List the proposed edits of a project, newest first. stale: true marks a pending one that can no longer be approved because the project has changed since.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        status: { type: 'string', enum: [...PROPOSAL_STATUSES], description: 'Only proposals with this status.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, status, ...range }) {
      const all = (await listProposals(projectId)).filter((proposal) => !status || proposal.status === status);
      const { entries, nextOffset } = page(all, range);
      return { projectId, proposals: entries, nextOffset };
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
    run: ({ projectId, proposalId, ...view }) => readProposal(projectId, proposalId, view),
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
    run: ({ projectId, proposalId }, { principal }) => approveProposal(projectId, proposalId, principal),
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
    async run({ projectId, proposalId, reason }, { principal }) {
      return { proposal: await rejectProposal(projectId, proposalId, principal, reason) };
    },
  }),
];
