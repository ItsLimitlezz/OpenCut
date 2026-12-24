// What is stored of a run of the built-in agent, and how clients see it. The conversation with the model
// is not here: the agent loop keeps it, in server/agent-runs, under the same id.
import type { LlmProvider } from '../../shared/llm-providers.ts';
import type { RunBudget, RunUsage } from '../agent-runs/direct-model.ts';
import { findAction } from './agent-actions.ts';
import type { RunPolicy, WaitsFor } from './agent-host.ts';
import { listQuestions } from './agent-questions.ts';
import { announceChange } from './agent-requests.ts';
import { type Actor, ApiError, type JsonObject } from './contract.ts';
import { withLock } from './lock.ts';
import { findProposal } from './proposals.ts';
import { recordStore, type StoredRecord } from './records.ts';

export interface AgentRunRequest {
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly policy?: Partial<RunPolicy>;
  readonly budget?: Partial<Limits>;
}

/** Of the whole run, with everything that continues it. */
export type Limits = Pick<RunBudget, 'maxRequests' | 'maxTokens' | 'maxCostUsd'>;

/** A tool call of the model. */
export interface RunStep {
  readonly toolCallId: string;
  readonly tool: string;
  readonly status: 'running' | 'done' | 'failed' | 'stopped';
  /** The project as the model knew it. A call that is repeated after a crash must work on this one again. */
  readonly revision: string | null;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly waitsFor?: WaitsFor;
  /** Of an export or a transcription. */
  readonly jobId?: string;
  readonly error?: string;
}

export const RUN_STATUSES = ['running', 'paused', 'completed', 'failed', 'cancelled'] as const;

export interface AgentRun extends StoredRecord {
  readonly createdBy: Actor;
  /** As it was sent, to recognise the same request. */
  readonly request: AgentRunRequest;
  readonly provider: LlmProvider;
  readonly model: string;
  readonly policy: RunPolicy;
  readonly budget: Limits;
  readonly usage: RunUsage;
  readonly status: (typeof RUN_STATUSES)[number];
  /** The project as the model knew it when it made its last calls, with the edits it made since. */
  readonly revision: string | null;
  /** As it has read it since. This counts from its next request on: until then it has not seen the result. */
  readonly readRevision?: string;
  readonly imageChars: number;
  /** What it was told after the prompt, oldest first. */
  readonly continuations: ReadonlyArray<{ readonly requestId: string; readonly message: string; readonly budget?: Partial<Limits>; readonly at: number }>;
  readonly steps: readonly RunStep[];
  readonly answer?: string;
  /** Why it failed or paused. */
  readonly error?: string;
  readonly endedAt?: number;
  /** Set when a backup brought the unfinished run back. */
  readonly restoredAt?: number;
}

export const agentRuns = recordStore<AgentRun>('agent-runs', (value) => (
  RUN_STATUSES.includes(value.status as AgentRun['status']) && Number.isFinite(value.createdAt)
    && Array.isArray(value.steps) && Array.isArray(value.continuations)
    && [value.createdBy, value.request, value.policy, value.budget, value.usage].every((part) => part !== null && typeof part === 'object')
    ? value as unknown as AgentRun
    : null
));

/** Nothing more happens in it, whatever anybody does. */
export const isOver = ({ status }: Pick<AgentRun, 'status'>): boolean => status !== 'running' && status !== 'paused';

export async function requireAgentRun(projectId: string, id: string): Promise<AgentRun> {
  const run = await agentRuns.read(projectId, id);
  if (!run) throw new ApiError('not_found', `No agent run ${id} in this project.`);
  return run;
}

export function changeAgentRun(
  { projectId, id }: Pick<AgentRun, 'projectId' | 'id'>,
  change: (run: AgentRun) => Partial<AgentRun>,
): Promise<AgentRun> {
  return withLock(`agent-run:${id}`, async () => {
    const run = await requireAgentRun(projectId, id);
    const changed = { ...run, ...change(run) };
    await agentRuns.write(changed);
    announceChange(id);
    return changed;
  });
}

async function isUndecided(projectId: string, { kind, id }: WaitsFor): Promise<boolean> {
  const request = kind === 'question'
    ? (await listQuestions(projectId)).find((question) => question.id === id)
    : await findAction(projectId, id) ?? await findProposal(projectId, id);
  return request?.status === 'pending';
}

/** What a person has to decide or answer before the run can go on. */
async function waitingFor({ projectId, status, steps }: AgentRun): Promise<JsonObject[]> {
  if (status !== 'running') return [];
  const waiting: JsonObject[] = [];
  for (const { status: state, tool, startedAt, waitsFor } of steps) {
    if (state !== 'running' || !waitsFor || !await isUndecided(projectId, waitsFor)) continue;
    const { kind, id } = waitsFor;
    waiting.push({ kind, tool, ...(kind === 'question' ? { questionId: id } : { approvalId: id }), since: startedAt });
  }
  return waiting;
}

export type ShownRun = JsonObject & { readonly status: AgentRun['status'] | 'waiting' };

/** Without its steps and its answer, as lists have it. */
export async function runOverview(run: AgentRun): Promise<ShownRun> {
  const { id, projectId, createdAt, createdBy, request, provider, model, policy, budget, usage, error, endedAt } = run;
  const waiting = await waitingFor(run);
  return {
    id, projectId, status: waiting.length ? 'waiting' : run.status, waitingFor: waiting, error,
    prompt: request.prompt, provider, model, policy, budget,
    usage: {
      ...usage,
      ...(usage.costUsd === null ? { costNote: `Unknown: the operator has set no prices for ${provider}/${model}.` } : {}),
    },
    createdAt, createdBy, endedAt,
  };
}

export async function runView(run: AgentRun): Promise<ShownRun> {
  const { revision, continuations, steps, answer } = run;
  return { ...await runOverview(run), answer, revision, continuations, steps };
}

