// What agent runs wait for: decisions about edits and external actions, and answers to questions.
// The work itself is in ../agent-actions.ts, ../proposals.ts and ../agent-questions.ts.
import {
  ACTION_STATUSES, approveAction, findAction, listActions, rejectAction,
} from '../agent-actions.ts';
import { answerQuestion, listQuestions, QUESTION_STATUSES, type QuestionStatus, type Reply } from '../agent-questions.ts';
import { RUN_ID } from '../agent-requests.ts';
import { ApiError, defineOperation, type JsonObject, type Operation } from '../contract.ts';
import {
  approveProposal, findProposal, listProposals, PROPOSAL_STATUSES, proposalChanges, rejectProposal,
} from '../proposals.ts';
import { PAGE, page, type PageArguments, PROJECT_ID, recordId } from '../schema.ts';

interface OneApproval {
  readonly projectId: string;
  readonly approvalId: string;
}

const APPROVAL_ID = recordId('Id of an entry of list_approvals.');
const APPROVAL_STATUSES = [...new Set([...PROPOSAL_STATUSES, ...ACTION_STATUSES])];

/** An approval is an external action or a proposed edit. Both kinds keep their own ids. */
async function kindOf({ projectId, approvalId }: OneApproval): Promise<'action' | 'edit'> {
  if (await findAction(projectId, approvalId)) return 'action';
  if (await findProposal(projectId, approvalId)) return 'edit';
  throw new ApiError('not_found', `No approval ${approvalId} in this project.`);
}

export const approvalOperations: readonly Operation[] = [
  defineOperation<{ projectId: string; runId?: string; status?: string } & PageArguments>({
    name: 'list_approvals',
    description: 'List what needs or needed a decision, newest first: the external actions that agent runs asked for (kind "action", with input and estimated cost) and all proposed edits (kind "edit", with their changes). stale: true marks a pending one that can no longer be approved because the project has changed since.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        runId: RUN_ID,
        status: { enum: APPROVAL_STATUSES, description: 'Only entries with this status. "pending" ones wait for a decision.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, runId, status, ...range }) {
      const all = [
        ...(await listActions(projectId)).map((action) => ({ ...action, kind: 'action' as const })),
        ...(await listProposals(projectId)).map((proposal) => ({ ...proposal, kind: 'edit' as const })),
      ].filter((entry) => (!runId || entry.runId === runId) && (!status || entry.status === status))
        .sort((left, right) => right.createdAt - left.createdAt);
      const { entries, nextOffset } = page(all, range);
      const approvals: JsonObject[] = [];
      // One after the other: each is stored together with a whole project.
      for (const entry of entries) {
        approvals.push(entry.kind === 'edit' ? { ...entry, changes: await proposalChanges(projectId, entry.id) } : { ...entry });
      }
      return { projectId, approvals, nextOffset };
    },
  }),
  defineOperation<OneApproval>({
    name: 'approve_action',
    description: 'Approve an entry of list_approvals. An external action is sent, which can cost money, and an edit is put in place. Fails with stale_revision if the project has changed since it was asked for. Approving again never sends anything twice: it returns what became of the first time. Look at status: "submitted" has a jobId, "failed" and "outcome_unknown" a message, and "submitting" is still on its way.',
    scope: 'review',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, approvalId: APPROVAL_ID },
      required: ['projectId', 'approvalId'],
      additionalProperties: false,
    },
    async run(args, { principal, signal }) {
      const { projectId, approvalId } = args;
      const kind = await kindOf(args);
      if (kind === 'action') return { approval: { kind, ...await approveAction(projectId, approvalId, principal, signal) } };
      const { proposal, ...change } = await approveProposal(projectId, approvalId, principal);
      return { approval: { kind, ...proposal }, ...change };
    },
  }),
  defineOperation<OneApproval & { reason?: string }>({
    name: 'reject_action',
    description: 'Turn down an entry of list_approvals. Nothing is sent, the project does not change, and it can no longer be approved.',
    scope: 'review',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        approvalId: APPROVAL_ID,
        reason: { type: 'string', maxLength: 2000, description: 'Why, for the agent.' },
      },
      required: ['projectId', 'approvalId'],
      additionalProperties: false,
    },
    async run(args, { principal }) {
      const kind = await kindOf(args);
      const reject = kind === 'action' ? rejectAction : rejectProposal;
      return { approval: { kind, ...await reject(args.projectId, args.approvalId, principal, args.reason) } };
    },
  }),
  defineOperation<{ projectId: string; runId?: string; status?: QuestionStatus } & PageArguments>({
    name: 'list_questions',
    description: 'List the questions that agent runs ask, newest first. A run waits while its question is pending. Answer with answer_question.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        runId: RUN_ID,
        status: { enum: QUESTION_STATUSES, description: 'Only questions with this status.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, runId, status, ...range }) {
      const all = (await listQuestions(projectId)).filter((question) => (
        (!runId || question.runId === runId) && (!status || question.status === status)
      ));
      const { entries, nextOffset } = page(all, range);
      return { projectId, questions: entries, nextOffset };
    },
  }),
  defineOperation<{ projectId: string; questionId: string } & Reply>({
    name: 'answer_question',
    description: 'Answer a question of an agent run, which then goes on. The first answer counts and cannot be changed.',
    scope: 'review',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        questionId: recordId('Question id from list_questions.'),
        answers: {
          type: 'object',
          description: 'By the id of each field: a text, the value of an option, or for "multi" a list of values.',
          additionalProperties: {
            anyOf: [
              { type: 'string', pattern: '\\S', maxLength: 4000 },
              { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, uniqueItems: true },
            ],
          },
        },
        message: { type: 'string', pattern: '\\S', maxLength: 4000, description: 'What to tell the agent besides or instead of that, for example that no option fits.' },
      },
      required: ['projectId', 'questionId'],
      additionalProperties: false,
    },
    async run({ projectId, questionId, answers, message }, { principal }) {
      return { question: await answerQuestion(projectId, questionId, { answers, message }, principal) };
    },
  }),
];
