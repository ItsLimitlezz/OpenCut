// The tools of the built-in agent. They are the operations of this service, called with the rights
// of the key that started the run, so a run can do nothing that its key could not do itself. What the
// policy of the run leaves to people waits here for their decision. The model only sees the outcome.
import type { AgentToolSchema } from '../../src/agent/tool-schema.ts';
import { type ActionPolicy, externalActions, requestAction, waitForAction } from './agent-actions.ts';
import { askQuestion, QUESTION_SCHEMA, waitForAnswer } from './agent-questions.ts';
import { requestIdOf } from './agent-requests.ts';
import { type Actor, ApiError, type JsonObject, type Principal, type ResultImage, type Scope } from './contract.ts';
import { createDispatcher, toApiError } from './dispatch.ts';
import { EDIT_STEPS } from './edit-tools.ts';
import { activePrincipal } from './machine-keys.ts';
import { captionPresetOperations } from './operations/caption-presets.ts';
import { editOperations } from './operations/edits.ts';
import { frameOperations } from './operations/frames.ts';
import { jobOperations } from './operations/jobs.ts';
import { projectOperations } from './operations/projects.ts';
import { transcriptionOperations } from './operations/transcriptions.ts';
import { uploadOperations } from './operations/uploads.ts';
import { approveProposal, createProposal, proposalChanges, rejectProposal, waitForProposal } from './proposals.ts';
import { argumentValidator } from './schema.ts';
import type { EditStep } from './transaction.ts';
import { requireUpload } from './uploads.ts';

export interface RunPolicy extends ActionPolicy {
  /** Of the project: at once, only after an approval, or not at all. */
  readonly edits: 'apply' | 'ask' | 'deny';
  readonly export: 'allow' | 'deny';
}

/** What a tool call belongs to. */
export interface HostRun {
  readonly id: string;
  readonly projectId: string;
  readonly createdBy: Actor;
  readonly policy: RunPolicy;
  /** Whether the model takes pictures. */
  readonly images: boolean;
  /** Characters of pictures that the model has been shown. */
  readonly imageChars: number;
}

export interface HostCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly args: JsonObject;
  /** The project as the model knew it when it first made this call. Null before it has read the timeline. */
  readonly revision: string | null;
}

/** What a call waits for somebody to decide or answer, by its id in list_approvals or list_questions. */
export interface WaitsFor {
  readonly kind: 'approval' | 'question';
  readonly id: string;
}

export interface HostOutcome {
  readonly result: JsonObject;
  /** The project after an edit of the run. */
  readonly revision?: string;
  /** The project as the model has read it. */
  readonly readRevision?: string;
  readonly imageChars?: number;
}

const operations = [
  ...projectOperations, ...editOperations, ...captionPresetOperations, ...transcriptionOperations, ...frameOperations, ...jobOperations,
  ...uploadOperations,
];
const dispatcher = createDispatcher(operations);

/** Filled in by the host. The model must not choose them. */
const HOST_ARGUMENTS = ['projectId', 'expectedRevision', 'requestId'];
/** Every request sends all pictures of the run again, and the store of a run has room for 4 MiB. */
const MAX_IMAGE_CHARS = 2 * 1024 * 1024;
const MAX_IMAGES = 4;
/** The agent loop shortens longer results, and then nextOffset would skip what it left out. */
const PAGE_SIZE = 20;
const DEFAULT_LONG_EDGE = 512;
const LONG_EDGE = { type: 'integer', minimum: 160, maximum: 768, description: `Longer side of the images in pixels. Default ${DEFAULT_LONG_EDGE}.` };
/** Shorter than the time after which the agent loop gives up on a tool. */
const DECISION_MS = 23 * 60 * 60_000;

type Condition = (run: Pick<HostRun, 'policy' | 'images'>) => boolean;

/** Whoever approves a paid video approves that it joins the media pool. It gets on a timeline only by an edit. */
const importsPaid = ({ paid, edits }: RunPolicy): boolean => paid === 'ask' && edits !== 'deny';

/** Reading is always allowed. A transcription changes the project without an approval, so it needs "apply". */
const OPERATION_TOOLS: Readonly<Record<string, Condition>> = {
  read_timeline: () => true,
  list_assets: () => true,
  describe_tools: () => true,
  inspect: () => true,
  list_caption_presets: () => true,
  render_frames: ({ images }) => images,
  start_transcription: ({ policy }) => policy.edits === 'apply',
  import_upload: ({ policy }) => importsPaid(policy),
  start_export: ({ policy }) => policy.export === 'allow',
  get_job: () => true,
  list_jobs: () => true,
};

/** Where a run may do less than the operation of the same name. */
const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  import_upload: 'Add a generated video to the media pool, by the uploadId in the output of its completed job. Each one can be imported once. Then use apply_edit to place it.',
};

interface HostTool {
  readonly schema: AgentToolSchema;
  readonly allowed: Condition;
}

function shownSchema(name: string, inputSchema: JsonObject): JsonObject {
  const properties = Object.fromEntries(Object.entries(inputSchema.properties as Record<string, JsonObject>)
    .filter(([property]) => !HOST_ARGUMENTS.includes(property)));
  if (name === 'render_frames') {
    for (const list of ['frames', 'seconds']) properties[list] = { ...properties[list], maxItems: MAX_IMAGES };
    properties.longEdge = LONG_EDGE;
  }
  if (properties.limit) properties.limit = { ...properties.limit, maximum: PAGE_SIZE, description: `Most entries to return. Default ${PAGE_SIZE}.` };
  const required = ((inputSchema.required ?? []) as string[]).filter((property) => !HOST_ARGUMENTS.includes(property));
  return { ...inputSchema, properties, required };
}

const hostTool = (name: string, description: string, inputSchema: JsonObject, allowed: Condition): HostTool => (
  { schema: { name, description, input_schema: inputSchema as AgentToolSchema['input_schema'] }, allowed }
);

const EDIT_SCHEMA = {
  type: 'object',
  properties: {
    edits: EDIT_STEPS,
    summary: { type: 'string', pattern: '\\S', maxLength: 2000, description: 'What the edit does and why, for the person who reviews it.' },
  },
  required: ['edits', 'summary'],
  additionalProperties: false,
};

const OWN_TOOLS: readonly HostTool[] = [
  ...Object.entries(OPERATION_TOOLS).map(([name, allowed]) => {
    const { description, inputSchema } = operations.find((operation) => operation.name === name)!;
    return hostTool(name, TOOL_DESCRIPTIONS[name] ?? description, shownSchema(name, inputSchema), allowed);
  }),
  hostTool(
    'apply_edit',
    'Change the project with editor tools. All edits are applied together or not at all. A person may have to approve them first: the call then waits, and its status says what became of it.',
    EDIT_SCHEMA, ({ policy }) => policy.edits !== 'deny',
  ),
  hostTool(
    'ask_followup_questions', 'Ask the user what you cannot find out or decide yourself. Waits for the answer.',
    QUESTION_SCHEMA as unknown as JsonObject, () => true,
  ),
];
/** External actions check their input themselves. */
const validators = new Map(OWN_TOOLS.map(({ schema: { name, input_schema: inputSchema } }) => (
  [name, argumentValidator({ name, inputSchema })] as const
)));

/** Everything a run could use. External actions can be registered later than this module loads. */
const allTools = (): readonly HostTool[] => [
  ...OWN_TOOLS,
  ...externalActions().map(({ name, description, inputSchema, effect }) => hostTool(
    name, `${description} ${effect === 'paid' ? 'This costs money' : 'This sends something away'}, so a person has to approve it first. The call waits for that.`,
    inputSchema, ({ policy }) => policy[effect] === 'ask',
  )),
];

/** For the agent loop, which looks up every tool that a run may ever have used. */
export const toolCatalog = (): AgentToolSchema[] => allTools().map(({ schema }) => schema);

/** What the policy gives to the model. */
export function toolsOf(run: Pick<HostRun, 'policy' | 'images'>): AgentToolSchema[] {
  return allTools().filter(({ allowed }) => allowed(run)).map(({ schema }) => schema);
}

const EDITS: Record<RunPolicy['edits'], string> = {
  apply: 'Your edits are applied at once.',
  ask: 'A person approves each edit before it is applied. Put what belongs together into one apply_edit call, with a summary that a reviewer understands. If an edit is rejected, follow the reason; do not send the same edit again.',
  deny: 'You cannot edit in this run. Look at the project and answer.',
};

/** The system prompt. The one of the editor names tools that only a browser has. */
export const instructionsFor = ({ edits }: RunPolicy): string => `You edit a video project in OpenChatCut, on a server and without a screen. The user gave you a task and is not watching, so finish it yourself.

- Call read_timeline first. describe_tools lists the editor tools for apply_edit and inspect, and with the name of a tool it returns the arguments. Look them up before you use a tool for the first time.
- ${EDITS[edits]}
- If a tool answers stale_revision, somebody else changed the project and nothing of yours was written: read the timeline again and redo the edit against what is there now.
- After an edit that changes the picture, look at the frames it touched with render_frames if you have that tool.
- Exports, transcriptions and generated videos are made in the background: follow them with get_job and waitSeconds.
- Ask the user only what you can neither find out nor decide.
- When you are done, say in a few sentences what you changed and what is still open. Never claim something that no tool result shows.`;

const EDIT_SCOPE = { apply: 'edit', ask: 'propose', deny: undefined } as const;

/** What a key needs for a run with this policy, with the setting that needs it. */
export function scopesFor(policy: RunPolicy): ReadonlyArray<{ readonly scope: Scope; readonly why: string }> {
  const { edits, export: exports } = policy;
  const scope = EDIT_SCOPE[edits];
  return [
    { scope: 'read', why: 'Every run' },
    ...(scope ? [{ scope, why: `The policy edits "${edits}"` }] : []),
    ...(exports === 'allow' ? [{ scope: 'export' as const, why: 'The policy export "allow"' }] : []),
    // Asked for now, not when the video is already paid for.
    ...(importsPaid(policy) ? [{ scope: 'upload' as const, why: 'The policy paid "ask", to add what was made to the project,' }] : []),
  ];
}

/** The rights that the key of the run has now. */
async function principalOf({ createdBy }: HostRun): Promise<Principal> {
  const principal = await activePrincipal(createdBy.id);
  if (!principal) throw new ApiError('forbidden', 'The key that started this run was revoked or has expired.');
  return principal;
}

/** A job id must be a random UUID by its form. The same call always gets the same one. */
function jobIdOf({ projectId, id: runId }: HostRun, { toolCallId }: HostCall): string {
  const id = requestIdOf('job', projectId, { runId, toolCallId });
  return `${id.slice(0, 14)}4${id.slice(15, 19)}8${id.slice(20)}`;
}

function knownRevision({ revision }: HostCall): string {
  if (revision === null) throw new ApiError('invalid_request', 'Call read_timeline first.');
  return revision;
}

async function decided<T>(wait: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  const limit = AbortSignal.timeout(DECISION_MS);
  try {
    return await wait(AbortSignal.any([signal, limit]));
  } catch (error) {
    if (!limit.aborted || signal.aborted) throw error;
    throw new ApiError('unavailable', 'Nobody has decided for 23 hours. Finish without it, and say what is still open.');
  }
}

type Wait = (waitsFor: WaitsFor) => Promise<void>;

async function edit(run: HostRun, call: HostCall, principal: Principal, wait: Wait, signal: AbortSignal): Promise<HostOutcome> {
  const { projectId, policy } = run;
  const { edits, summary } = call.args as unknown as { edits: readonly EditStep[]; summary: string };
  await dispatcher.authorize(principal, policy.edits === 'apply' ? 'edit' : 'propose', projectId);
  const { id, status } = await createProposal({
    projectId, expectedRevision: knownRevision(call), edits, summary, principal, origin: { runId: run.id, toolCallId: call.toolCallId },
  });
  if (status === 'pending' && policy.edits === 'ask') await wait({ kind: 'approval', id });
  if (status === 'pending' && policy.edits === 'apply') {
    await approveProposal(projectId, id, principal).catch(async (error: unknown) => {
      // Nobody is asked about this one, so it must not wait for a decision.
      await rejectProposal(projectId, id, principal, 'It could not be applied.').catch(() => undefined);
      throw error;
    });
  }
  const proposal = await decided((until) => waitForProposal(projectId, id, until), signal);
  if (proposal.status === 'rejected') {
    return { result: { status: 'rejected', reason: proposal.reason ?? 'No reason was given.', note: 'The project did not change.' } };
  }
  const { resultRevision: revision } = proposal;
  return { result: { status: 'applied', revision, changes: await proposalChanges(projectId, id) }, revision, readRevision: undefined };
}

async function externalAction(run: HostRun, call: HostCall, principal: Principal, wait: Wait, signal: AbortSignal): Promise<HostOutcome> {
  const { projectId, policy } = run;
  await dispatcher.authorize(principal, 'agent', projectId);
  const { id, status: before } = await requestAction({
    projectId, runId: run.id, toolCallId: call.toolCallId, tool: call.name, input: call.args, revision: knownRevision(call), policy, principal,
  });
  if (before === 'pending') await wait({ kind: 'approval', id });
  const { status, jobId, message, reason } = await decided((until) => waitForAction(projectId, id, until), signal);
  const note = status === 'stale' ? 'The project changed before anybody approved this. Read the timeline again before you ask once more.' : undefined;
  return { result: { status, jobId, message, reason, note } };
}

async function question(run: HostRun, call: HostCall, principal: Principal, wait: Wait, signal: AbortSignal): Promise<HostOutcome> {
  const { projectId } = run;
  await dispatcher.authorize(principal, 'agent', projectId);
  const { id, status } = await askQuestion({ projectId, runId: run.id, toolCallId: call.toolCallId, form: call.args, principal });
  if (status === 'pending') await wait({ kind: 'question', id });
  const { answers, message } = await decided((until) => waitForAnswer(projectId, id, until), signal);
  return { result: { answers, message } };
}

async function operation(run: HostRun, call: HostCall, principal: Principal, signal: AbortSignal): Promise<HostOutcome> {
  const { projectId } = run;
  const { name, revision } = call;
  const has = (argument: string) => (
    argument in (operations.find((known) => known.name === name)!.inputSchema.properties as JsonObject)
  );
  if (name === 'render_frames' && run.imageChars >= MAX_IMAGE_CHARS) {
    throw new ApiError('invalid_request', 'This run has looked at as many pictures as it may. Go on without more of them.');
  }
  if (name === 'import_upload') {
    const { paid } = await requireUpload(projectId, call.args.uploadId as string);
    if (!paid) throw new ApiError('forbidden', 'A run can only import what was generated for this project. Others import what they uploaded themselves.');
  }
  const result = await dispatcher.dispatch(name, {
    ...(name === 'render_frames' ? { longEdge: DEFAULT_LONG_EDGE } : {}),
    ...(has('limit') ? { limit: PAGE_SIZE } : {}),
    ...call.args,
    ...(has('projectId') ? { projectId } : {}),
    ...(has('requestId') ? { requestId: jobIdOf(run, call) } : {}),
    ...(name === 'import_upload' ? { expectedRevision: knownRevision(call) } : {}),
    // What is exported is what the model has seen.
    ...(name === 'start_export' && revision !== null ? { expectedRevision: revision } : {}),
  }, { principal, signal });
  const images = (result.images ?? []) as readonly ResultImage[];
  const current = result.revision as string | undefined;
  return {
    result: {
      ...result,
      ...(result.images ? { images: images.map(({ frame }) => ({ frame })), __images: images.map(({ frame, data }) => ({ frame, base64: data })) } : {}),
      ...(name !== 'read_timeline' && name !== 'import_upload' && current !== undefined && revision !== null && current !== revision
        ? { note: 'The project has changed since you read the timeline. Read it again before you edit.' } : {}),
    },
    ...(name === 'read_timeline' ? { readRevision: current } : {}),
    ...(name === 'import_upload' ? { revision: current } : {}),
    imageChars: images.reduce((sum, { data }) => sum + data.length, 0),
  };
}

/**
 * Carry out one call. Repeating it with the same revision, for example after a crash, does nothing twice
 * and returns what became of it the first time. `wait` is called before the call begins to wait for a
 * person. Rejects with an ApiError that the model may see, or when `signal` aborts.
 */
export async function carryOut(run: HostRun, call: HostCall, wait: Wait, signal: AbortSignal): Promise<HostOutcome> {
  const { name, args } = call;
  try {
    const principal = await principalOf(run);
    const tool = allTools().find(({ schema }) => schema.name === name);
    // The agent loop also lets through tools that it did not offer to the model.
    if (!tool?.allowed(run)) throw new ApiError('forbidden', `The policy of this run does not allow ${name}.`);
    validators.get(name)?.(args);
    if (name === 'apply_edit') return await edit(run, call, principal, wait, signal);
    if (name === 'ask_followup_questions') return await question(run, call, principal, wait, signal);
    if (name in OPERATION_TOOLS) return await operation(run, call, principal, signal);
    return await externalAction(run, call, principal, wait, signal);
  } catch (error) {
    signal.throwIfAborted();
    throw toApiError(error, `${name} of agent run ${run.id}`);
  }
}
