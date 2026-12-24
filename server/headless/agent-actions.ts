// Actions outside the project that an agent run may only request: they cost money or send something
// away. Nothing is sent until somebody approves the exact request. What cannot be undone is sent at
// most once: "submitting" is on disk before it, and from there on this service only asks what became of it.
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type AgentRequest, announceChange, assertSameRequest, countPending, requestIdOf, storeRequest, type ToolCall, waitForChange, withdrawRequests,
} from './agent-requests.ts';
import { type Actor, actorOf, ApiError, type JsonObject, type Principal, serviceStopping } from './contract.ts';
import { withLock } from './lock.ts';
import { requireKeyOfRun } from './machine-keys.ts';
import { recordStore } from './records.ts';
import { argumentValidator } from './schema.ts';
import { requireProject, requireRevision } from './transaction.ts';

export interface ActionEstimate {
  /** Null when it is not known. The note must then say why. */
  readonly costUsd: number | null;
  /** For whoever decides: what this does and what the price is based on. */
  readonly note: string;
}

export interface Submission {
  /** The same for every look at this request. Give it to the provider as idempotency key if it takes one. */
  readonly submissionId: string;
  readonly projectId: string;
  readonly signal: AbortSignal;
}

export interface ExternalAction<Input = JsonObject> {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input; must be a closed object. */
  readonly inputSchema: JsonObject;
  readonly effect: 'paid' | 'upload';
  /** Must not send or start anything. */
  estimate(input: Input): ActionEstimate | Promise<ActionEstimate>;
  /**
   * Send the request, once, without retries, and return the id under which its work can be followed.
   * Throw SubmissionRefused only if it surely did not go through. After any other error it may have.
   */
  submit(input: Input, submission: Submission): Promise<{ readonly jobId: string }>;
  /** The id of the work if the request arrived. Undefined if it cannot be found, which proves nothing. */
  lookup?(submission: Submission): Promise<string | undefined>;
}

/** Nothing was sent, or the provider turned it down before it cost anything. Clients see the message. */
export class SubmissionRefused extends Error {}

export interface ActionPolicy {
  readonly paid: 'ask' | 'deny';
  readonly upload: 'ask' | 'deny';
}

export const ACTION_STATUSES = [
  'pending', 'rejected', 'stale', 'withdrawn', 'submitting', 'submitted', 'failed', 'outcome_unknown',
] as const;
type ActionStatus = (typeof ACTION_STATUSES)[number];

/** What an approval is about. Neither the project nor any of this may have changed since. */
interface ExactRequest {
  readonly tool: string;
  readonly effect: ExternalAction['effect'];
  readonly input: JsonObject;
  readonly estimate: ActionEstimate;
  readonly revision: string;
}

export interface ActionRecord extends AgentRequest, ExactRequest {
  readonly status: ActionStatus;
  readonly requestSha256: string;
  readonly decidedAt?: number;
  readonly decidedBy?: Actor;
  /** Of a rejection. */
  readonly reason?: string;
  /** Of a submitted one. */
  readonly jobId?: string;
  /** Why it failed or was withdrawn by a restore, or what to do when the outcome is unknown. */
  readonly message?: string;
}

/** Longer than any provider may take to answer. Gemini has 15 minutes. */
const SUBMIT_MS = 16 * 60_000;
const LOOKUP_MS = 60_000;
/** Shorter than the time after which proxies and clients give up on a request. */
const ANSWER_MS = 30_000;
const STOP_WAIT_MS = 5_000;

const UNKNOWN = 'It is not known whether this request went through, so it was not sent again. Look at the account of the provider before you request it again.';

const store = recordStore<ActionRecord>('actions', (value) => (
  ACTION_STATUSES.includes(value.status as ActionStatus) && Number.isFinite(value.createdAt)
    && [value.runId, value.toolCallId, value.tool, value.revision, value.requestSha256].every((text) => typeof text === 'string')
    ? value as unknown as ActionRecord
    : null
));

const registered = new Map<string, { readonly action: ExternalAction; readonly validate: (input: unknown) => JsonObject }>();

export function registerExternalAction<Input>(action: ExternalAction<Input>): void {
  if (registered.has(action.name)) throw new Error(`duplicate external action ${action.name}`);
  registered.set(action.name, { action: action as unknown as ExternalAction, validate: argumentValidator(action) });
}

/** For the tool list of a run. */
export function externalActions(): readonly ExternalAction[] {
  return [...registered.values()].map(({ action }) => action);
}

/** Submissions and lookups that this process is busy with. */
const underway = new Map<string, Promise<void>>();
/** Outcomes that could not be stored, for example on a full disk. Newer than the records. */
const unsaved = new Map<string, ActionRecord>();
let stopping = new AbortController();
let accepting = true;

function digest({ projectId, tool, effect, input, estimate, revision }: ExactRequest & { readonly projectId: string }): string {
  return createHash('sha256').update(JSON.stringify([projectId, tool, effect, input, estimate, revision])).digest('hex');
}

export async function findAction(projectId: string, id: string): Promise<ActionRecord | undefined> {
  const action = unsaved.get(id) ?? await store.read(projectId, id);
  return action?.projectId === projectId ? action : undefined;
}

async function requireAction(projectId: string, id: string): Promise<ActionRecord> {
  const action = await findAction(projectId, id);
  if (!action) throw new ApiError('not_found', `No action ${id} in this project.`);
  return action;
}

export const countPendingActions = (projectIds: readonly string[]) => countPending(store, projectIds);

/** Newest first. stale: true marks a pending one that can no longer be approved. */
export async function listActions(projectId: string): Promise<Array<ActionRecord & { readonly stale?: true }>> {
  const actions = await store.list(projectId);
  const { revision } = await requireProject(projectId);
  return actions.map((action) => (
    action.status === 'pending' && action.revision !== revision ? { ...action, stale: true } : unsaved.get(action.id) ?? action
  ));
}

/**
 * Ask for an action. It waits as "pending" until somebody decides: see waitForAction(). Repeating the
 * call returns what this tool call requested before, whatever has become of it.
 */
export async function requestAction({ projectId, runId, toolCallId, tool, input, revision, policy, principal }: ToolCall & {
  readonly projectId: string;
  readonly tool: string;
  readonly input: JsonObject;
  /** The project as the model knows it. */
  readonly revision: string;
  readonly policy: ActionPolicy;
  readonly principal: Principal;
}): Promise<ActionRecord> {
  const id = requestIdOf('action', projectId, { runId, toolCallId });
  return withLock(`action:${id}`, async () => {
    const existing = await findAction(projectId, id);
    if (existing) {
      assertSameRequest([existing.tool, existing.input, existing.revision], [tool, input, revision]);
      return existing;
    }
    const known = registered.get(tool);
    if (!known) throw new ApiError('invalid_request', `There is no external action "${tool}".`);
    const { action, validate } = known;
    const { effect } = action;
    if (policy[effect] !== 'ask') {
      throw new ApiError('forbidden', `The policy of this run does not allow ${effect === 'paid' ? 'paid actions' : 'uploads'}, so ${tool} was not requested.`);
    }
    validate(input);
    await requireRevision(projectId, revision);
    const request: ExactRequest = { tool, effect, input, estimate: await action.estimate(input), revision };
    const requested: ActionRecord = {
      id, projectId, runId, toolCallId, createdAt: Date.now(), createdBy: actorOf(principal),
      status: 'pending', ...request, requestSha256: digest({ projectId, ...request }),
    };
    await storeRequest(store, requested, ({ status }) => status === 'pending' || status === 'submitting');
    return requested;
  });
}

async function change(action: ActionRecord, changes: Partial<ActionRecord>): Promise<ActionRecord> {
  const changed = { ...action, ...changes };
  await store.write(changed);
  unsaved.delete(action.id);
  announceChange(action.id);
  return changed;
}

/** Give up waiting when `signal` aborts, also if the provider's code does not. */
async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const settled = new AbortController();
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true, signal: settled.signal });
  });
  return Promise.race([work, aborted]).finally(() => settled.abort());
}

/** What became of an approved request. Undefined when the service stops before that is known: the next one goes on. */
async function outcomeOf({ id, projectId, tool, input }: ActionRecord, send: boolean): Promise<Partial<ActionRecord> | undefined> {
  const action = registered.get(tool)?.action; // Missing if an older version runs now.
  const submission = (ms: number): Submission => (
    { submissionId: id, projectId, signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(ms)]) }
  );
  if (stopping.signal.aborted) return undefined;
  if (action && send) {
    const attempt = submission(SUBMIT_MS);
    try {
      const { jobId } = await unlessAborted(action.submit(input, attempt), attempt.signal);
      return { status: 'submitted', jobId };
    } catch (error) {
      if (error instanceof SubmissionRefused) return { status: 'failed', message: error.message };
      console.error(`[headless] action ${id} (${tool}) may not have gone through:`, error);
    }
  }
  if (action?.lookup && !stopping.signal.aborted) {
    const look = submission(LOOKUP_MS);
    try {
      const jobId = await unlessAborted(action.lookup(look), look.signal);
      if (jobId) return { status: 'submitted', jobId };
    } catch (error) {
      console.error(`[headless] could not find out what became of action ${id} (${tool}):`, error);
    }
  }
  return stopping.signal.aborted ? undefined : { status: 'outcome_unknown', message: UNKNOWN };
}

/** Send an approved request that is stored as "submitting", or only look for it if it may have been sent before. */
function follow(action: ActionRecord, send: boolean): void {
  const work = outcomeOf(action, send).then(async (outcome) => {
    if (!outcome) return;
    await change(action, outcome).catch((error: unknown) => {
      console.error(`[headless] could not store what became of action ${action.id}:`, error);
      unsaved.set(action.id, { ...action, ...outcome });
      announceChange(action.id);
    });
  });
  underway.set(action.id, work.finally(() => underway.delete(action.id)));
}

const REFUSALS: Partial<Record<ActionStatus, string>> = {
  rejected: 'This action was already rejected.',
  withdrawn: 'The run that asked for this action has ended, so it is no longer needed.',
  stale: 'The project changed before this action was approved. The run has to request it again.',
};
/** Why nobody can decide about it any more. A restore says more about the ones it has withdrawn. */
const refusalOf = ({ status, message }: ActionRecord) => (status === 'withdrawn' ? message : undefined) ?? REFUSALS[status];

async function submitApproved(action: ActionRecord, principal: Principal): Promise<void> {
  const { projectId, tool, revision } = action;
  if (action.requestSha256 !== digest(action)) {
    throw new ApiError('conflict', 'The stored request of this action is damaged. Reject it, so that the run can request it again.');
  }
  if (!registered.has(tool)) throw new ApiError('conflict', `This service does not know the action "${tool}" any more. Reject it.`);
  await requireKeyOfRun(action.createdBy.id, 'agent');
  await requireRevision(projectId, revision).catch(async (error: unknown) => {
    if (error instanceof ApiError && error.code === 'stale_revision') await change(action, { status: 'stale' });
    throw error;
  });
  if (!accepting) throw serviceStopping();
  follow(await change(action, { status: 'submitting', decidedAt: Date.now(), decidedBy: actorOf(principal) }), true);
}

/**
 * Approve a pending action and send it. Approving again never sends it again: it returns what became
 * of the request, and looks for it once more if that was unknown. The request goes on when `signal`
 * aborts. Returns after 30 seconds at the latest, perhaps still "submitting".
 */
export async function approveAction(projectId: string, id: string, principal: Principal, signal: AbortSignal): Promise<ActionRecord> {
  await withLock(`action:${id}`, async () => {
    const action = await requireAction(projectId, id);
    const refusal = refusalOf(action);
    if (refusal) throw new ApiError('conflict', refusal);
    if (action.status === 'pending') return submitApproved(action, principal);
    if ((action.status !== 'outcome_unknown' && action.status !== 'submitting') || underway.has(id)) return;
    if (!accepting) throw serviceStopping();
    follow(await change(action, { status: 'submitting', message: undefined }), false);
  });
  return waitForAction(projectId, id, AbortSignal.any([signal, stopping.signal, AbortSignal.timeout(ANSWER_MS)]))
    .catch(() => requireAction(projectId, id));
}

export function rejectAction(projectId: string, id: string, principal: Principal, reason?: string): Promise<ActionRecord> {
  return withLock(`action:${id}`, async () => {
    const action = await requireAction(projectId, id);
    if (action.status === 'rejected') return action;
    if (action.status !== 'pending') {
      throw new ApiError('conflict', refusalOf(action) ?? 'This action was already approved, so it can no longer be rejected.');
    }
    return change(action, { status: 'rejected', decidedAt: Date.now(), decidedBy: actorOf(principal), ...(reason ? { reason } : {}) });
  });
}

/** Call when a run has ended for good: nobody can then approve what it was still waiting for. */
export function withdrawActions(projectId: string, runId: string): Promise<void> {
  return withdrawRequests('action', store, projectId, runId);
}

/** Resolves once it is decided and, if it was approved, what became of it. */
export function waitForAction(projectId: string, id: string, signal: AbortSignal): Promise<ActionRecord> {
  return waitForChange(
    id, () => requireAction(projectId, id), ({ status }) => status !== 'pending' && status !== 'submitting', signal,
  );
}

/** Find out what became of the requests that a previous service was sending. Does not wait for the providers. */
export async function recoverActions(): Promise<void> {
  stopping = new AbortController();
  accepting = true;
  underway.clear();
  unsaved.clear();
  for (const projectId of await store.projectIds()) {
    for (const action of await store.list(projectId)) if (action.status === 'submitting') follow(action, false);
  }
}

/** Give requests that are being sent a moment to end. The next service looks for the others. */
export async function stopActions(): Promise<void> {
  accepting = false;
  const timer = new AbortController();
  const all = () => Promise.all(underway.values());
  await Promise.race([all(), delay(STOP_WAIT_MS, undefined, { signal: timer.signal }).catch(() => undefined)]);
  timer.abort();
  stopping.abort(new DOMException('The service is stopping', 'AbortError'));
  await all();
  for (const action of unsaved.values()) {
    await store.write(action).catch((error: unknown) => console.error(`[headless] could not store what became of action ${action.id}:`, error));
  }
}
