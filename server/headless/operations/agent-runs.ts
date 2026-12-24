// Giving work to the built-in agent and following it. The work itself is in ../agent-runs.ts. What a run
// waits for is decided with the operations in approvals.ts.
import { type AgentRunRequest, agentRuns, RUN_STATUSES, runOverview, type ShownRun } from '../agent-run-record.ts';
import {
  cancelAgentRun, type Continuation, continueAgentRun, DEFAULT_BUDGET, DEFAULT_POLICY, readAgentRun, startAgentRun,
} from '../agent-runs.ts';
import { defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { PAGE, page, type PageArguments, PROJECT_ID, recordId, REQUEST_ID } from '../schema.ts';

interface OneRun {
  readonly projectId: string;
  readonly runId: string;
}

const RUN_ID = recordId('Run id from start_agent_run or list_agent_runs.');
const requestId = (description: string): JsonObject => ({ ...REQUEST_ID, description });
const policy = (values: readonly string[], standard: string, description: string): JsonObject => (
  { enum: values, description: `${description} Default "${standard}".` }
);

const BUDGET = {
  type: 'object',
  description: 'Limits for the whole run. When one is reached, the run pauses before its next request to the model.',
  properties: {
    maxRequests: { type: 'integer', minimum: 1, maximum: 1000, description: `Requests to the model. Default ${DEFAULT_BUDGET.maxRequests}.` },
    maxTokens: { type: 'integer', minimum: 1000, maximum: 100_000_000, description: `Tokens in and out, the history counted again with each request. Default ${DEFAULT_BUDGET.maxTokens}.` },
    maxCostUsd: { type: 'number', exclusiveMinimum: 0, maximum: 10_000, description: 'US dollars for the model. Only if the operator has set its prices. Does not include paid actions, which are approved one by one.' },
  },
  additionalProperties: false,
};

export const agentRunOperations: readonly Operation[] = [
  defineOperation<AgentRunRequest & { readonly projectId: string; readonly requestId: string }>({
    name: 'start_agent_run',
    description: 'Give the built-in agent a task on a project. It works on the server by itself, with a model that costs money and with no more rights than your key has. '
      + 'Returns at once: follow it with get_agent_run. The policy says what it may do, and what it leaves to you waits in list_approvals.',
    scope: 'agent',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        requestId: requestId('A new lowercase UUID that becomes the run id. Sending the same request again returns the same run, so it is safe after a lost reply.'),
        prompt: { type: 'string', pattern: '\\S', maxLength: 20_000, description: 'The task: what the result should be, and what must not change.' },
        provider: { type: 'string', minLength: 1, maxLength: 50, description: 'Model provider, such as anthropic. Default: the one that the operator chose, or the only one that is set up.' },
        model: { type: 'string', minLength: 1, maxLength: 200, description: 'Model of the provider. Default: the one in the settings of the service.' },
        policy: {
          type: 'object',
          description: 'What the agent may do. It cannot change this itself.',
          properties: {
            edits: policy(['apply', 'ask', 'deny'], DEFAULT_POLICY.edits, 'Changes to the project: at once (needs the scope edit), after you approve each one (needs propose), or not at all.'),
            export: policy(['allow', 'deny'], DEFAULT_POLICY.export, 'Exports. "allow" needs the scope export.'),
            paid: policy(['ask', 'deny'], DEFAULT_POLICY.paid, 'Actions that cost money, such as generating a video. Each one needs an approval. "ask" also needs the scope upload, unless edits is "deny", because the run adds the approved video to the media pool.'),
            upload: policy(['ask', 'deny'], DEFAULT_POLICY.upload, 'Actions that send something to another service. Each one needs an approval.'),
          },
          additionalProperties: false,
        },
        budget: BUDGET,
      },
      required: ['projectId', 'requestId', 'prompt'],
      additionalProperties: false,
    },
    async run(request, { principal }) {
      return { run: await startAgentRun(request, principal) };
    },
  }),
  defineOperation<OneRun & { readonly waitSeconds?: number }>({
    name: 'get_agent_run',
    description: 'Read what a run of the agent does. status "waiting" means that it needs somebody: waitingFor has an approvalId for approve_action or reject_action, or a questionId for answer_question. '
      + '"paused" means that it stopped before the end, and error says why: go on with continue_agent_run. "completed", "failed" and "cancelled" are final, and answer is what the agent says at the end.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        runId: RUN_ID,
        waitSeconds: { type: 'integer', minimum: 0, maximum: 55, description: 'Answer when the status is no longer "running" or after this many seconds. Default 0: at once.' },
      },
      required: ['projectId', 'runId'],
      additionalProperties: false,
    },
    async run({ projectId, runId, waitSeconds = 0 }, { signal }) {
      return { run: await readAgentRun(projectId, runId, waitSeconds * 1000, signal) };
    },
  }),
  defineOperation<{ readonly projectId: string; readonly status?: ShownRun['status'] } & PageArguments>({
    name: 'list_agent_runs',
    description: 'List the agent runs of a project, newest first, without their steps and answers. Only the newest 200 that are over are kept.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        status: { enum: ['waiting', ...RUN_STATUSES], description: 'Only runs with this status. "waiting" ones need somebody.' },
        ...PAGE,
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId, status, ...range }) {
      const all = await Promise.all((await agentRuns.list(projectId)).map(runOverview));
      const { entries, nextOffset } = page(all.filter((run) => !status || run.status === status), range);
      return { projectId, runs: entries, nextOffset };
    },
  }),
  defineOperation<Continuation>({
    name: 'continue_agent_run',
    description: 'Let a paused run go on, for example with a larger budget. It keeps what it knows, its policy and what it has used. Only the key that started it, or the operator, can do this.',
    scope: 'agent',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        runId: RUN_ID,
        requestId: requestId('A new lowercase UUID. Sending the same request again continues the run only once.'),
        message: { type: 'string', pattern: '\\S', maxLength: 20_000, description: 'What to tell the agent, such as "Go on".' },
        budget: { ...BUDGET, description: 'New limits for the whole run, what it has used so far included. Default: as before.' },
      },
      required: ['projectId', 'runId', 'requestId', 'message'],
      additionalProperties: false,
    },
    async run(continuation, { principal }) {
      return { run: await continueAgentRun(continuation, principal) };
    },
  }),
  defineOperation<OneRun>({
    name: 'cancel_agent_run',
    description: 'Stop a run for good. Edits that were applied and jobs that were started stay. What it was asking for can no longer be approved, except a proposed edit. A run that is over is returned unchanged.',
    scope: 'agent',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, runId: RUN_ID },
      required: ['projectId', 'runId'],
      additionalProperties: false,
    },
    async run({ projectId, runId }) {
      return { run: await cancelAgentRun(projectId, runId) };
    },
  }),
];
