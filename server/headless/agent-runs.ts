// Runs of the built-in agent. The loop that talks to the model is the one of the editor, in
// server/agent-runs. This file is the browser tab for it: it starts the loop, carries out the tools
// through agent-host.ts, counts what the model costs, and goes on with a run after a restart.
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { HOSTED_RUN_IDS } from '../../src/agent/runtime-ledger.ts';
import { createDirectLanguageModel, withRunBudget } from '../agent-runs/direct-model.ts';
import { executeRun, type ServerRunHost, type ServerRunInput } from '../agent-runs/executor.ts';
import { deferRunExecution, startDeferredRun, startResumedRun } from '../agent-runs/run-admission.ts';
import { continueServerRun } from '../agent-runs/run-continuation.ts';
import {
  cancelRunRecovery, claimRunRecoveryTool, purgeRunRecoveryForProject, recordRunBrowserOutcome, runRecoveryKeyOf,
} from '../agent-runs/run-recovery-runtime.ts';
import { runRecoveryStore } from '../agent-runs/run-recovery-store.ts';
import {
  cancelRun, claimToolRequest, createRun, flushRunPersistence, getRun, isRunTerminal, prepareRunAdmission,
  recoverServerRun, RunStoreLimitError, type ServerRun, settleToolResult, waitForRunEvents,
} from '../agent-runs/store.ts';
import { activateOfflineAgentRuntimeBackend } from '../external-agent/agent-runtime-persistence.ts';
import { withdrawActions } from './agent-actions.ts';
import { carryOut, type RunPolicy, scopesFor, toolCatalog, toolsOf } from './agent-host.ts';
import { type AgentModel, chooseModel, openAiApiMode, ratesOf, supportsImages } from './agent-models.ts';
import { withdrawQuestions } from './agent-questions.ts';
import { waitForChange } from './agent-requests.ts';
import {
  type AgentRun, type AgentRunRequest, agentRuns, changeAgentRun, isOver, type Limits, requireAgentRun, type RunStep, runView, type ShownRun,
} from './agent-run-record.ts';
import { actorOf, ApiError, type JsonObject, OPERATOR, type Principal, serviceStopping } from './contract.ts';
import { toApiError } from './dispatch.ts';
import { withLock } from './lock.ts';
import { isKeyActive } from './machine-keys.ts';
import { whyRestoredRunEnds } from './restored.ts';

/** Reads and small edits are cheap to allow, anything else has to be asked for. */
export const DEFAULT_POLICY: RunPolicy = { edits: 'ask', export: 'deny', paid: 'deny', upload: 'deny' };
export const DEFAULT_BUDGET = { maxRequests: 60, maxTokens: 2_000_000 };
const MAX_OPEN = 10;
const KEEP_OVER = 200;
const MAX_STEPS = 200;
const MAX_CONTINUATIONS = 100;
const MAX_ANSWER_TOKENS = 32_000;
const MAX_ERROR_LENGTH = 4000;
const STOP_WAIT_MS = 10_000;
const RETRY_MS = 10_000;
/** How long the agent loop keeps what it knew of a run that is over. */
const KEEP_LEDGER_MS = 7 * 24 * 60 * 60_000;
/** Names this service as the one that carries out a tool call. The next one repeats the call under the same name. */
const CLAIM_ID = 'headless';

const KEY_GONE = 'The key that started this run was revoked or has expired, so the run ended. Start a new one with another key.';
const RESTARTED = 'The service was restarted in the middle of your work. The results above are complete. Go on where you left off.';

const EDITS: Record<RunPolicy['edits'], string> = {
  apply: 'Your edits are applied at once.',
  ask: 'A person approves each edit before it is applied. Put what belongs together into one apply_edit call, with a summary that a reviewer understands. If an edit is rejected, follow the reason; do not send the same edit again.',
  deny: 'You cannot edit in this run. Look at the project and answer.',
};

const instructionsFor = ({ edits }: RunPolicy): string => `You edit a video project in OpenChatCut, on a server and without a screen. The user gave you a task and is not watching, so finish it yourself.

- Call read_timeline first. describe_tools lists the editor tools for apply_edit and inspect, and with the name of a tool it returns the arguments. Look them up before you use a tool for the first time.
- ${EDITS[edits]}
- If a tool answers stale_revision, somebody else changed the project and nothing of yours was written: read the timeline again and redo the edit against what is there now.
- After an edit that changes the picture, look at the frames it touched with render_frames if you have that tool.
- Exports and transcriptions run in the background: follow them with get_job and waitSeconds.
- Ask the user only what you can neither find out nor decide.
- When you are done, say in a few sentences what you changed and what is still open. Never claim something that no tool result shows.`;

const host = (): ServerRunHost => ({
  catalog: toolCatalog(),
  authorityText: '- This service carries out your tool calls itself, with the rights of the key that started the run and within its policy.',
});

/** Runs that this process works on. */
const live = new Map<string, { readonly projectId: string; readonly stop: AbortController; readonly ended: Promise<void> }>();
let accepting = false;
let stopped = new AbortController();

/** Starting, continuing and cancelling one run take turns. */
const inTurn = <T>(id: string, work: () => Promise<T>): Promise<T> => withLock(`agent-run-control:${id}`, work);

type Outcome = { readonly result: JsonObject } | { readonly error: string };
interface Call {
  readonly toolCallId: string;
  readonly name: string;
  readonly args?: JsonObject;
  readonly argsDigest: string;
}

/** Carry out a tool call and keep what happened. Undefined if the run stopped first: whoever goes on with it repeats the call. */
async function carry(agentRun: AgentRun, { toolCallId, name, args = {} }: Call, signal: AbortSignal): Promise<Outcome | undefined> {
  const isThis = (step: RunStep) => step.toolCallId === toolCallId;
  const change = (step: Partial<RunStep>, more: (run: AgentRun) => Partial<AgentRun> = () => ({})) => changeAgentRun(agentRun, (run) => (
    { ...more(run), steps: run.steps.map((known) => (isThis(known) ? { ...known, ...step } : known)) }
  ));
  try {
    const run = await changeAgentRun(agentRun, ({ steps, revision }) => (steps.some(isThis) ? {} : {
      steps: [...steps.slice(-MAX_STEPS + 1), { toolCallId, tool: name, status: 'running', startedAt: Date.now(), revision }],
    }));
    const { revision } = run.steps.find(isThis)!;
    const { result, revision: known, imageChars = 0 } = await carryOut(
      { ...run, images: supportsImages(run) }, { toolCallId, name, args, revision },
      async (waitsFor) => { await change({ waitsFor }); }, signal,
    );
    const job = result.job as { readonly id: string } | undefined;
    // Before the model gets the result: its next call has to work on this revision.
    await change({ status: 'done', endedAt: Date.now(), jobId: job?.id }, (now) => (
      { revision: known ?? now.revision, imageChars: now.imageChars + imageChars }
    ));
    return { result };
  } catch (reason) {
    if (signal.aborted) return undefined;
    const { code, message } = toApiError(reason, `${name} of agent run ${agentRun.id}`);
    const error = `${code}: ${message}`.slice(0, MAX_ERROR_LENGTH);
    await change({ status: 'failed', endedAt: Date.now(), error });
    return { error };
  }
}

/** Store the outcome of a call, then give it to the model if the loop is waiting for it. */
function deliver(run: ServerRun, { toolCallId, argsDigest }: Call, outcome: Outcome): void {
  const settled = { toolCallId, argsDigest, claimId: CLAIM_ID, ...outcome };
  const stored = recordRunBrowserOutcome(run, settled);
  if (stored !== 'recorded' && stored !== 'duplicate') throw new Error(`The outcome of tool call ${toolCallId} was not stored (${stored}).`);
  settleToolResult(run, settled);
}

async function serve(agentRun: AgentRun, run: ServerRun, call: Call, signal: AbortSignal): Promise<void> {
  try {
    const claim = { toolCallId: call.toolCallId, argsDigest: call.argsDigest, claimId: CLAIM_ID };
    const claims = [claimRunRecoveryTool(run, claim), claimToolRequest(run, claim)];
    if (claims.some((answer) => answer !== 'claimed')) throw new Error(`Tool call ${call.toolCallId} was not granted (${claims}).`);
    const outcome = await carry(agentRun, call, signal);
    if (outcome) deliver(run, call, outcome);
  } catch (error) {
    if (signal.aborted) return;
    console.error(`[headless] agent run ${agentRun.id} stops, because a tool call failed:`, error);
    run.abort?.abort(new Error('The service could not carry out a tool call. Continue the run to try it again.'));
  }
}

/** What a browser tab does for the editor: watch the events of the run and carry out the tools it asks for. */
async function serveTools(agentRun: AgentRun, run: ServerRun, from: number, signal: AbortSignal): Promise<void> {
  const calls: Array<Promise<void>> = [];
  let last = from;
  while (!signal.aborted && !isRunTerminal(run)) {
    await waitForRunEvents(run, last, signal);
    for (const { id, type, data } of run.events.filter((event) => event.id > last)) {
      last = id;
      if (type === 'tool-request') calls.push(serve(agentRun, run, data as Call, signal));
    }
  }
  await Promise.all(calls);
}

/** Call the model until the run is over or pauses. */
async function attempt(agentRun: AgentRun, stop: AbortSignal, ...[run, input, deps]: Parameters<typeof executeRun>): Promise<void> {
  const { budget, createdBy, usage } = agentRun;
  const over = new AbortController();
  const tools = serveTools(agentRun, run, run.eventCursor, AbortSignal.any([stop, over.signal]));
  let { requests } = usage;
  const working = executeRun(run, input, {
    ...deps,
    createApiModel: (provider, model, apiMode) => withRunBudget(
      createDirectLanguageModel(provider, model, apiMode),
      { ...budget, rates: ratesOf(agentRun), used: usage },
      async (now) => {
        if (now.requests > requests && !await isKeyActive(createdBy.id)) throw new Error(KEY_GONE);
        requests = now.requests;
        await changeAgentRun(agentRun, () => ({ usage: now }));
      },
    ),
  });
  const abort = () => run.abort?.abort(stop.reason);
  stop.addEventListener('abort', abort, { once: true });
  if (stop.aborted) abort();
  try {
    await working;
  } finally {
    stop.removeEventListener('abort', abort);
    over.abort();
    await tools;
  }
}

type Ending = Pick<AgentRun, 'status' | 'answer' | 'error'>;

function endingOf({ status, error, events }: ServerRun): Ending {
  const segment = events.slice(Math.max(0, events.findLastIndex(({ type }) => type === 'text-start')));
  const answer = segment.filter(({ type }) => type === 'text-delta').map(({ data }) => (data as { text: string }).text).join('') || undefined;
  if (status === 'completed' || status === 'cancelled') return { status, answer };
  return { status: status === 'failed' ? 'failed' : 'paused', answer, error: error ?? 'The run stopped without a reason. Continue it.' };
}

/** Store how it ended. Tries until it works, because otherwise the run would seem to go on. */
async function settle(agentRun: AgentRun, ending: Ending, signal?: AbortSignal): Promise<AgentRun> {
  const { projectId, id } = agentRun;
  for (;;) {
    try {
      if (isOver(ending)) await Promise.all([withdrawActions(projectId, id), withdrawQuestions(projectId, id)]);
      const ended = await changeAgentRun(agentRun, ({ steps }) => ({
        error: undefined, ...ending,
        ...(isOver(ending) ? {
          endedAt: Date.now(), steps: steps.map((step) => (step.status === 'running' ? { ...step, status: 'stopped' } : step)),
        } : {}),
      }));
      if (isOver(ended)) HOSTED_RUN_IDS.delete(id);
      return ended;
    } catch (error) {
      if (!signal || error instanceof ApiError && error.code === 'not_found') throw error;
      console.error(`[headless] could not store how agent run ${id} ended:`, error);
      await delay(RETRY_MS, undefined, { signal });
    }
  }
}

type Begin = (execute: typeof executeRun, signal: AbortSignal) => Promise<ServerRun>;

async function drive(agentRun: AgentRun, begin: Begin, signal: AbortSignal): Promise<void> {
  let run: ServerRun | undefined;
  let working: Promise<void> | undefined;
  let ending: Ending;
  try {
    run = await begin((...args) => (working = attempt(agentRun, signal, ...args)), signal);
    await working;
    ending = endingOf(run);
  } catch (error) {
    if (signal.aborted) return;
    const { code, message } = toApiError(error, `agent run ${agentRun.id}`);
    // What is gone does not come back, and everything else is worth another try.
    ending = { status: code === 'not_found' ? 'failed' : 'paused', error: message };
  }
  if (signal.aborted) return; // It goes on in the next service, or it was cancelled.
  if (ending.status === 'paused' && !await isKeyActive(agentRun.createdBy.id)) {
    if (run) await giveUp(run);
    ending = { ...ending, status: 'failed', error: KEY_GONE };
  }
  await settle(agentRun, ending, signal);
}

function launch(agentRun: AgentRun, begin: Begin): void {
  const { id, projectId } = agentRun;
  HOSTED_RUN_IDS.add(id);
  const stop = new AbortController();
  const ended = drive(agentRun, begin, stop.signal).catch((error: unknown) => {
    if (!stop.signal.aborted) console.error(`[headless] agent run ${id} was lost:`, error);
  }).finally(() => { live.delete(id); });
  live.set(id, { projectId, stop, ended });
}

/** End the loop of a run for good. */
async function giveUp(run: ServerRun): Promise<void> {
  if (!isRunTerminal(run)) await cancelRun(run);
  cancelRunRecovery(run);
}

/**
 * Go on with a run that paused or that an earlier service was working on: repeat the tool calls whose
 * outcome is not known, then ask the model again with everything it had.
 */
async function resume(agentRun: AgentRun, execute: typeof executeRun, signal: AbortSignal): Promise<ServerRun> {
  const { projectId, id, continuations } = agentRun;
  const lost = () => new ApiError('not_found', 'What the agent had done in this run is gone, for example because the library was restored from a backup. Start a new run.');
  const run = await recoverServerRun(projectId, id);
  if (!run) throw lost();
  const key = runRecoveryKeyOf(run);
  const saved = () => runRecoveryStore().load(key);
  const before = saved();
  // Without its record the agent loop reports every run as failed.
  if (!before && run.status !== 'completed' && run.status !== 'cancelled') throw lost();
  if (isRunTerminal(run) || !before) return run;

  await Promise.all(before.tools.filter(({ state }) => state === 'claimed').map(async (call) => {
    const outcome = await carry(agentRun, call, signal);
    if (outcome) deliver(run, call, outcome);
  }));
  // A service that was killed keeps its claim on the run for half a minute.
  for (let owned = saved(); owned?.ownerInstance && (owned.ownerExpiresAt ?? 0) > Date.now(); owned = saved()) {
    await delay(owned.ownerExpiresAt! - Date.now() + 50, undefined, { signal });
  }
  signal.throwIfAborted();
  if (saved()?.completion) {
    // The model had finished, and only the end was not stored.
    const started = startResumedRun(run, {}, '', execute, host());
    if (!started.ok) throw new ApiError('conflict', started.reason);
    return run;
  }
  runRecoveryStore().pauseAttempt(key, 'The service stopped.');
  const { attempts, attemptNumber, revision: expectedRevision } = saved()!;
  const asked = continuations.at(-1);
  const isNew = asked !== undefined && !attempts.some(({ continuationId }) => continuationId === asked.requestId);
  let refusal: string | undefined;
  continueServerRun(
    run,
    { expectedRevision, ...(isNew ? { continuationId: asked.requestId, message: asked.message } : { continuationId: `restart-${attemptNumber}`, message: RESTARTED }) },
    '', undefined,
    (_none, status, body) => { if (status >= 400) refusal = (body as { error: string }).error; },
    execute, host(),
  );
  if (refusal) throw new ApiError('conflict', refusal);
  return run;
}

function checkRights(policy: RunPolicy, principal: Principal): void {
  const missing = scopesFor(policy).find(({ scope }) => !principal.scopes.includes(scope));
  if (missing) throw new ApiError('forbidden', `${missing.why} needs a key with the "${missing.scope}" scope. A run can do no more than the key that starts it.`);
}

function checkBudget(budget: Limits, model: AgentModel): void {
  if (budget.maxCostUsd !== undefined && !ratesOf(model)) {
    throw new ApiError('invalid_request', `The operator has set no prices for ${model.provider}/${model.model}, so nobody can tell what it costs. Use maxTokens instead of maxCostUsd.`);
  }
}

/** Forget the oldest runs that are over, and refuse one more if too many are not. */
async function makeRoom(projectId: string): Promise<void> {
  const known = await agentRuns.list(projectId);
  const over = known.filter(isOver);
  if (known.length - over.length >= MAX_OPEN) {
    throw new ApiError('conflict', `This project already has ${MAX_OPEN} agent runs that are not over. Cancel one with cancel_agent_run, or wait.`);
  }
  await Promise.all(over.slice(KEEP_OVER).map(({ id }) => agentRuns.remove(projectId, id)));
}

/** Start a run. Sending the same request again returns the run that it started. */
export function startAgentRun(
  { projectId, requestId: id, ...request }: AgentRunRequest & { readonly projectId: string; readonly requestId: string },
  principal: Principal,
): Promise<ShownRun> {
  return inTurn(id, async () => {
    const existing = await agentRuns.read(projectId, id);
    if (existing ? !isDeepStrictEqual(existing.request, request) : getRun(id)) {
      throw new ApiError('conflict', 'This requestId already belongs to another agent run. Use a new one.');
    }
    if (existing) return runView(existing);
    if (!accepting) throw serviceStopping();
    const policy = { ...DEFAULT_POLICY, ...request.policy };
    const budget = { ...DEFAULT_BUDGET, ...request.budget };
    checkRights(policy, principal);
    const model = chooseModel(request);
    checkBudget(budget, model);
    await makeRoom(projectId);
    const agentRun: AgentRun = {
      id, projectId, createdAt: Date.now(), createdBy: actorOf(principal), request, ...model, policy, budget, status: 'running',
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, costUsd: ratesOf(model) ? 0 : null, estimated: false },
      revision: null, imageChars: 0, continuations: [], steps: [],
    };
    await agentRuns.write(agentRun);
    let run: ServerRun | undefined;
    try {
      run = createRun({ id, ...model, projectId, sessionGeneration: await prepareRunAdmission(projectId), backend: 'api' });
      await flushRunPersistence(run);
      const input: ServerRunInput = {
        ...host(), ...model, backend: 'api', openAiApiMode: openAiApiMode(), cacheMode: 'short', maxOutputTokens: MAX_ANSWER_TOKENS,
        messages: [{ role: 'user', content: request.prompt }], instructions: instructionsFor(policy),
        tools: toolsOf({ policy, images: supportsImages(model) }), autonomousAcceptance: false, maxAcceptanceIterations: 1, origin: '',
      };
      deferRunExecution(run, input);
    } catch (error) {
      if (run) await cancelRun(run).catch(() => undefined);
      await agentRuns.remove(projectId, id);
      if (error instanceof RunStoreLimitError) throw new ApiError('conflict', 'This service has too many agent runs that are not over. Cancel some or wait.');
      throw error;
    }
    const created = run;
    launch(agentRun, async (execute) => {
      startDeferredRun(created, execute);
      return created;
    });
    return runView(agentRun);
  });
}

export interface Continuation {
  readonly projectId: string;
  readonly runId: string;
  readonly requestId: string;
  readonly message: string;
  readonly budget?: Partial<Limits>;
}

/** Tell a paused run how to go on. Sending the same request again changes nothing. */
export function continueAgentRun({ projectId, runId, requestId, message, budget }: Continuation, principal: Principal): Promise<ShownRun> {
  return inTurn(runId, async () => {
    const run = await requireAgentRun(projectId, runId);
    const earlier = run.continuations.find((known) => known.requestId === requestId);
    if (earlier) {
      if (earlier.message === message && isDeepStrictEqual(earlier.budget, budget)) return runView(run);
      throw new ApiError('conflict', 'This requestId already continued the run with another message or budget. Use a new one.');
    }
    if (run.status === 'running') throw new ApiError('conflict', 'This run is still going on. Wait until it pauses, or cancel it. If it waits for you, approve, reject or answer.');
    if (isOver(run)) throw new ApiError('conflict', `This run is over (${run.status}). Start a new one.`);
    // It goes on with the rights of the key that started it, which must not reach another one.
    if (principal.id !== run.createdBy.id && principal.id !== OPERATOR.id) {
      throw new ApiError('forbidden', 'Only the key that started this run, or the operator, can continue it. Start a new run.');
    }
    if (!accepting) throw serviceStopping();
    if (run.continuations.length >= MAX_CONTINUATIONS) throw new ApiError('conflict', 'This run was continued too often. Start a new one.');
    const limits = { ...run.budget, ...budget };
    checkBudget(limits, run);
    await live.get(runId)?.ended;
    const continued = await changeAgentRun(run, ({ continuations }) => ({
      status: 'running', error: undefined, budget: limits,
      continuations: [...continuations, { requestId, message, ...(budget ? { budget } : {}), at: Date.now() }],
    }));
    launch(continued, (execute, signal) => resume(continued, execute, signal));
    return runView(continued);
  });
}

/** Stop a run for good. What it has already done stays. One that is over is returned unchanged. */
export function cancelAgentRun(projectId: string, runId: string): Promise<ShownRun> {
  return inTurn(runId, async () => {
    let agentRun = await requireAgentRun(projectId, runId);
    if (isOver(agentRun)) return runView(agentRun);
    const run = await recoverServerRun(projectId, runId);
    const working = live.get(runId);
    const cancelled = run && !isRunTerminal(run) ? cancelRun(run) : undefined;
    working?.stop.abort(new Error('The run was cancelled.'));
    await cancelled;
    await working?.ended;
    if (run) cancelRunRecovery(run);
    agentRun = await requireAgentRun(projectId, runId);
    // It may have ended by itself in the last moment.
    return runView(isOver(agentRun) ? agentRun : await settle(agentRun, run ? endingOf(run) : { status: 'cancelled' }));
  });
}

/** Answers once the run waits for somebody, pauses or is over, or after `waitMs`. */
export async function readAgentRun(projectId: string, runId: string, waitMs: number, signal: AbortSignal): Promise<ShownRun> {
  const read = async () => runView(await requireAgentRun(projectId, runId));
  if (waitMs) {
    const until = AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(waitMs)]);
    try {
      return await waitForChange(runId, read, ({ status }) => status !== 'running', until);
    } catch (error) {
      if (!until.aborted) throw error;
    }
  }
  return read();
}

/** Find the runs of an earlier service. The returned function goes on with them, in the background. */
export async function recoverAgentRuns(): Promise<() => void> {
  // Without this, the agent loop keeps its events in memory only.
  activateOfflineAgentRuntimeBackend();
  const runs = (await Promise.all((await agentRuns.projectIds()).map((projectId) => agentRuns.list(projectId)))).flat();
  return () => {
    accepting = true;
    stopped = new AbortController();
    for (const run of runs) {
      const ending = isOver(run) ? undefined : whyRestoredRunEnds(run);
      if (ending) {
        void settle(run, { status: 'failed', error: ending }, stopped.signal).catch(() => undefined); // It gives up only when the service stops.
        continue;
      }
      if (run.status === 'paused') HOSTED_RUN_IDS.add(run.id);
      if (run.status === 'running') launch(run, (execute, signal) => resume(run, execute, signal));
    }
  };
}

async function stop(runs: ReadonlyArray<{ readonly stop: AbortController; readonly ended: Promise<void> }>): Promise<void> {
  for (const { stop: controller } of runs) controller.abort(new DOMException('The service is stopping', 'AbortError'));
  const timer = new AbortController();
  await Promise.race([
    Promise.all(runs.map(({ ended }) => ended)), delay(STOP_WAIT_MS, undefined, { signal: timer.signal }).catch(() => undefined),
  ]);
  timer.abort();
}

/** Every run stays as it is, for the next service. */
export async function stopAgentRuns(): Promise<void> {
  accepting = false;
  stopped.abort();
  await stop([...live.values()]);
}

/** Drop what the agent loop has of deleted projects and of runs that ended long ago. The records go with the projects. */
export async function tidyAgentRuns(purgedProjects: readonly string[]): Promise<void> {
  const projects = await agentRuns.projectIds();
  if (!projects.length) return;
  const purged = projects.filter((projectId) => purgedProjects.includes(projectId));
  await stop([...live.values()].filter(({ projectId }) => purged.includes(projectId)));
  for (const projectId of purged) purgeRunRecoveryForProject(projectId);
  runRecoveryStore().purgeFinalizedBefore(Date.now() - KEEP_LEDGER_MS);
}
