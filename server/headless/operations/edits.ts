// Running editor tools on a project: as an edit, or to look something up.
import { makeDraft } from '../../../src/editor/store.ts';
import { clientErrorMessage } from '../../error-scrub.ts';
import { offlineEditorCatalogs } from '../../external-agent/offline-catalogs.ts';
import { offlineAgentContext } from '../../external-agent/offline-session-view.ts';
import { ApiError, defineOperation, type JsonObject, type Operation } from '../contract.ts';
import {
  argumentProblem,
  assertAllowedSteps,
  EDIT_STEPS,
  EDIT_TOOLS,
  executeEditTool,
  executeInspectTool,
  INSPECT_TOOLS,
  toolDescriptions,
} from '../edit-tools.ts';
import { EXPECTED_REVISION, PROJECT_ID } from '../schema.ts';
import { applyEdit, requireProject, type EditStep } from '../transaction.ts';

interface ApplyEditArguments {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly edits: readonly EditStep[];
  readonly summary?: string;
  readonly takeover?: boolean;
}

const applyEditOperation = defineOperation<ApplyEditArguments>({
  name: 'apply_edit',
  description: 'Change a project with editor tools. All edits are applied together, and only if the project is still at expectedRevision.',
  scope: 'edit',
  access: 'project',
  mutates: true,
  inputSchema: {
    type: 'object',
    properties: {
      projectId: PROJECT_ID,
      expectedRevision: EXPECTED_REVISION,
      edits: EDIT_STEPS,
      summary: { type: 'string', minLength: 1, maxLength: 500, description: 'What this change does, for the project history.' },
      takeover: { type: 'boolean', description: 'Edit even while a person has the project open for editing in the web editor. Without it such a call fails with project_busy. Changes that they have not saved yet can no longer be saved to this project.' },
    },
    required: ['projectId', 'expectedRevision', 'edits'],
    additionalProperties: false,
  },
  async run({ projectId, expectedRevision, edits, summary, takeover = false }, { principal }) {
    assertAllowedSteps(edits);
    // Taken from the tools themselves: the edit runtime redacts results and archives
    // long ones where a client cannot read them, new item ids included.
    const results: Array<{ readonly timeline: JsonObject; readonly result: unknown }> = [];
    const { steps, ...outcome } = await applyEdit({
      projectId,
      expectedRevision,
      steps: edits,
      principal,
      summary,
      takeover,
      toolsChecked: true,
      executeTool: async (tool, args, context) => {
        const { timelines, activeTimelineId } = context.getDoc();
        const { id, name } = timelines.find((timeline) => timeline.id === activeTimelineId) ?? timelines[0]!;
        const result = await executeEditTool(tool, args, context);
        results.push({ timeline: { id, name }, result });
        return result;
      },
    });
    return {
      projectId,
      ...outcome,
      results: steps.map(({ tool, changed }, index) => ({ tool, changed, ...results[index] })),
    };
  },
});

const describeTools = defineOperation<{ readonly tool?: string }>({
  name: 'describe_tools',
  description: 'List the tools for apply_edit, propose_edit and inspect, or return the arguments of one tool.',
  scope: 'read',
  access: 'open',
  mutates: false,
  inputSchema: {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: [...EDIT_TOOLS, ...INSPECT_TOOLS], description: 'Describe this tool in full. Default: a short list of all of them.' },
    },
    additionalProperties: false,
  },
  async run({ tool }) {
    const tools = toolDescriptions();
    if (tool) return { tool: tools.find(({ name }) => name === tool) };
    return {
      tools: tools.map(({ name, kind, description }) => ({
        name,
        kind,
        summary: description.split(/(?<=\.) (?=[A-Z])/, 1)[0],
      })),
    };
  },
});

const inspect = defineOperation<{ readonly projectId: string; readonly tool: string; readonly args?: JsonObject }>({
  name: 'inspect',
  description: 'Run a tool that only reads: the script, transcript, captions, markers, or the built-in library.',
  scope: 'read',
  access: 'project',
  mutates: false,
  inputSchema: {
    type: 'object',
    properties: {
      projectId: PROJECT_ID,
      tool: {
        type: 'string',
        enum: [...INSPECT_TOOLS, 'manage_effects', 'clean_script'],
        description: 'Tool to run. describe_tools returns its arguments. manage_effects accepts action "list" only, clean_script needs dryRun true.',
      },
      args: { type: 'object', description: 'Arguments of the tool.' },
    },
    required: ['projectId', 'tool'],
    additionalProperties: false,
  },
  async run({ projectId, tool, args = {} }) {
    if (tool === 'manage_effects' && args.action !== 'list') {
      throw new ApiError('invalid_request', 'inspect runs manage_effects with action "list" only. Use apply_edit to change effects.');
    }
    if (tool === 'clean_script' && args.dryRun !== true) {
      throw new ApiError('invalid_request', 'inspect runs clean_script with dryRun true only. Use apply_edit to clean clips.');
    }
    // A search in the library takes many seconds over a very long query.
    const problem = argumentProblem(tool, args)
      ?? (JSON.stringify(args).length > 5000 ? 'These arguments are too long. Shorten them.' : null);
    if (problem) throw new ApiError('invalid_request', problem, { tool });
    const { doc, revision } = await requireProject(projectId);
    // A draft of its own, never saved, so that nothing a tool does can reach the project.
    const context = offlineAgentContext(makeDraft(doc), projectId, await offlineEditorCatalogs());
    const result = await executeInspectTool(tool, args, context);
    if (result !== null && typeof result === 'object' && 'error' in result) {
      throw new ApiError('invalid_request', clientErrorMessage(result.error), { tool });
    }
    return { projectId, revision, result };
  },
});

export const editOperations: readonly Operation[] = [applyEditOperation, describeTools, inspect];
