// The editor tools a remote client may run. Each one only changes the draft document:
// nothing here may read files, reach the network or start long-running work.
import type { AgentContext } from '../../src/agent/context.ts';
import { validateAgentToolInvocation } from '../../src/agent/execution-policy.ts';
import type { AgentToolSchema } from '../../src/agent/tool-schema.ts';
import { editCaptions } from '../../src/agent/tools/captions-actions.ts';
import { execLibraryTool } from '../../src/agent/tools/library-tools.ts';
import { CAPTION_STYLES } from '../../src/captions/styles.ts';
import { captionLines, isTranslationStale } from '../../src/captions/translate.ts';
import { makeDraft } from '../../src/editor/store.ts';
import { captionsOnTrack, defaultTrackId, resolveTrackId, type ProjectDoc, type TimelineState } from '../../src/editor/types.ts';
import { ExternalEditorCallError } from '../external-agent/broker.ts';
import { executeOfflineTool } from '../external-agent/offline-executor.ts';
import { validateOfflineInvocation } from '../external-agent/offline-runtime-support.ts';
import { offlineExternalToolSchemas } from '../external-agent/offline-tools.ts';
import { attachTranscripts, TRANSCRIBE_TRACK } from './attach-transcript.ts';
import { findCaptionPreset } from './caption-presets.ts';
import { CLEAN_SCRIPT, cleanScript } from './clean-script.ts';
import { ApiError, type JsonObject } from './contract.ts';
import { effectSettingsProblem } from './effect-settings.ts';
import type { EditStep } from './transaction.ts';

export const EDIT_TOOLS = [
  'edit_item',
  'update_item_props',
  'move_item',
  'set_item_timing',
  'split_item',
  'duplicate_item',
  'remove_item',
  'clear_timeline',
  'edit_track',
  'manage_timelines',
  'set_aspect_ratio',
  'transcribe_track',
  'clean_script',
  'apply_script',
  'edit_captions',
  'manage_effects',
  'add_motion_graphic',
  'add_audio',
  'manage_markers',
  'update_watermark',
] as const;

/** Tools that only read the stored project or the built-in catalogs. */
export const INSPECT_TOOLS = [
  'read_project',
  'read_script',
  'read_transcript',
  'find_transcript',
  'read_captions',
  'browse_library',
  'list_templates',
  'search_templates',
  'list_audio',
] as const;

/**
 * Most list entries in one request. The time for them grows with their square, and nothing
 * else in the service runs meanwhile: 6,000 new clips in a project of 2,000 took a minute.
 */
const MAX_LIST_ENTRIES = 1000;

/** The edits argument of apply_edit and propose_edit. */
export const EDIT_STEPS: JsonObject = {
  type: 'array',
  minItems: 1,
  maxItems: 100,
  description: 'Tools to run in order as one change. If any of them fails, none is applied. '
    + 'They act on the active timeline: to edit another one, make manage_timelines action=switch the first step. '
    + 'A copy made with action=duplicate is active, and its clips have the same ids as those of the original. '
    + `The lists in them may have ${MAX_LIST_ENTRIES} entries in total.`,
  items: {
    type: 'object',
    properties: {
      tool: { type: 'string', enum: [...EDIT_TOOLS], description: 'Editor tool. describe_tools returns its arguments.' },
      args: { type: 'object', description: 'Arguments of the tool.' },
    },
    required: ['tool', 'args'],
    additionalProperties: false,
  },
};

/**
 * Tools that work differently here than in the editor, where they start speech recognition or
 * leave videos uncut. Their errors are for the caller.
 */
const OWN_TOOLS: Record<string, { readonly schema: AgentToolSchema; readonly run: (args: JsonObject, context: AgentContext) => JsonObject }> = {
  transcribe_track: { schema: TRANSCRIBE_TRACK, run: attachTranscripts },
  clean_script: { schema: CLEAN_SCRIPT, run: cleanScript },
};

/** Actions of allowed tools that do not work here, and what does. */
const REFUSED_ACTIONS: Record<string, Readonly<Record<string, string>>> = {
  manage_effects: { isolate_person: 'It needs the project open in the editor.' },
  edit_captions: Object.fromEntries(['list', 'save', 'rename', 'delete'].map((action) => (
    [`preset_${action}`, `Use the operation ${action}_caption_preset${action === 'list' ? 's' : ''}.`]
  ))),
};

/** The part of the library that needs video processing too. */
const REFUSED_CATEGORY = 'audio-fx';

/** Arguments given as JSON text. The tools ignore text that is not JSON. */
function parseJson(text: unknown): unknown {
  try {
    return JSON.parse(String(text));
  } catch {
    return null;
  }
}

/** A second language without its lines. The editor would ask a language model for them. */
function lacksLines({ tool, args }: EditStep): boolean {
  if (tool !== 'edit_captions') return false;
  const { mode, lines } = ((typeof args.json === 'string' ? parseJson(args.json) : args.json) ?? {}) as { mode?: unknown; lines?: unknown };
  return lines === undefined && (args.action === 'bilingual'
    || (args.action === 'language_mode' && typeof mode === 'string' && mode.trim() === 'bilingual'));
}

/** Everything in the arguments of a tool. Not recursive: they may be nested very deeply. */
function valuesIn(args: JsonObject): readonly unknown[] {
  const values: unknown[] = [args];
  for (const value of values) {
    if (value === null || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value)) {
      values.push(key === 'json' && typeof child === 'string' ? parseJson(child) : child);
    }
  }
  return values;
}

function countListEntries(steps: readonly EditStep[]): number {
  return steps.flatMap(({ args }) => valuesIn(args)).reduce<number>((count, value) => count + (Array.isArray(value) ? value.length : 0), 0);
}

/** What is wrong with the arguments of a tool, if anything. */
export function argumentProblem(tool: string, args: JsonObject): string | null {
  const own = OWN_TOOLS[tool];
  if (own) {
    const checked = validateAgentToolInvocation(own.schema, args, [own.schema]);
    return checked.ok ? null : checked.error;
  }
  try {
    validateOfflineInvocation(tool, args);
    return null;
  } catch (error) {
    if (error instanceof ExternalEditorCallError) return error.message;
    throw error;
  }
}

/** Refuse what is no plain edit of the document, or cannot work, before anything runs. */
export function assertAllowedSteps(steps: readonly EditStep[]): void {
  if (countListEntries(steps) > MAX_LIST_ENTRIES) {
    throw new ApiError('invalid_request', `The lists in these edits have more than ${MAX_LIST_ENTRIES} entries. Send them in several calls.`);
  }
  for (const [step, edit] of steps.entries()) {
    const { tool, args } = edit;
    const action = String(args.action);
    const instead = REFUSED_ACTIONS[tool]?.[action];
    const problem = instead
      ? `${tool} cannot do action "${action}" here. ${instead}`
      : lacksLines(edit)
        ? 'This API does not translate. Send the second language yourself: action=bilingual with json {"languageCode","lines":[…]}, one text for each entry of secondLanguage.lines in read_captions.'
        : argumentProblem(tool, args);
    if (problem) throw new ApiError('invalid_request', `edits[${step}]: ${problem}`, { step, tool });
  }
}

/** What the editor would otherwise write in Chinese on a new clip. */
const CLIP_DEFAULTS: Record<string, JsonObject> = { text: { name: 'Text', text: 'Text' }, solid: { name: 'Solid' } };

function withClipDefaults(args: JsonObject): JsonObject {
  if (!Array.isArray(args.adds)) return args;
  const adds = (args.adds as JsonObject[]).map((add) => {
    const defaults = Object.entries(CLIP_DEFAULTS[String(add.type)] ?? {});
    return { ...add, ...Object.fromEntries(defaults.filter(([key]) => !String(add[key] ?? '').trim())) };
  });
  return { ...args, adds };
}

/** Advice of the editor's tools that is different here. */
const EDITOR_ADVICE: ReadonlyArray<readonly [RegExp, string]> = [
  [/; (?:run|call) transcribe_track (?:first|again)|; transcribe it again|\. Transcribe it again before you apply script edits/g, '. Recognize its speech with start_transcription and then use transcribe_track.'],
  [/; run manage_transcript translation_ensure first/g, '. This API cannot translate.'],
  [/see preset_list/g, 'see list_caption_presets'],
  [/see manage_media_pool action=list/g, 'see list_media'],
];

/** The error of a tool, as this API can say it. */
const toolError = (message: unknown) => (
  EDITOR_ADVICE.reduce((text, [advice, instead]) => text.replaceAll(advice, instead), String(message))
);

/** To the tools, a clip of another timeline does not exist. */
function otherTimelineHint(args: JsonObject, { timelines, activeTimelineId }: ProjectDoc): string {
  const named = new Set(valuesIn(args));
  const active = timelines.find(({ id }) => id === activeTimelineId);
  for (const { id } of active?.items ?? []) named.delete(id);
  const other = timelines.find(({ id, items }) => id !== activeTimelineId && items.some((item) => named.has(item.id)));
  return other && active
    ? ` The clip is on timeline "${other.name}" (${other.id}), but edits act on the active timeline, "${active.name}". Make manage_timelines action=switch the first step.`
    : '';
}

type RunTool = typeof executeOfflineTool;

/** A video plays on through deleted words and shortened pauses, so that would cut nothing. */
async function videoWordsProblem(args: JsonObject, context: Parameters<RunTool>[2]): Promise<string | null> {
  const { getState, getDoc, commands } = makeDraft(context.getDoc());
  await executeOfflineTool('apply_script', { ...args, preview: false }, { ...context, getState, getDoc, commands });
  const before = new Map(context.getState().items.map(({ id, deletedWordIdx, gapCapsMs }) => [id, { deleted: new Set(deletedWordIdx), gapCapsMs }]));
  const cut = getState().items.find(({ id, kind, deletedWordIdx = [], gapCapsMs = {} }) => (
    kind !== 'audio' && (deletedWordIdx.some((index) => !before.get(id)?.deleted.has(index))
      || Object.entries(gapCapsMs).some(([index, ms]) => ms < (before.get(id)?.gapCapsMs?.[index] ?? Infinity)))
  ));
  return cut
    ? `"${cut.name}" is a ${cut.kind} clip and plays on through struck words and shortened pauses. Cut it with clean_script, which takes words in removeWords.`
    : null;
}

function runOwnTool(name: string, args: JsonObject, context: AgentContext): JsonObject {
  try {
    return OWN_TOOLS[name]!.run(args, context);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error.message.slice(0, 1000) + otherTimelineHint(args, context.getDoc()) };
  }
}

/**
 * Runs one step for applyEdit and draftEdit. Some tools report a failure only as
 * `ok: false`, after changing part of what was asked; that has to discard the edit too.
 */
export const executeEditTool: RunTool = async (name, args, context) => {
  if (OWN_TOOLS[name]) return runOwnTool(name, args, context);
  const problem = name === 'apply_script'
    ? await videoWordsProblem(args, context)
    : await effectSettingsProblem(name, args, context.getState().items);
  if (problem) return { error: problem };
  // Not through the executor: it would go on to look for faces in every video under the captions.
  const result = name === 'edit_captions'
    ? await editCaptions(args, context, (preset) => findCaptionPreset(context.getProjectId!(), preset))
    : await executeOfflineTool(name, name === 'edit_item' ? withClipDefaults(args) : args, context);
  if (result === null || typeof result !== 'object') return result;
  const { ok, error } = result as { ok?: unknown; error?: unknown };
  // Only the start of the message: the edit runtime replaces a long failure with a pointer to its archive.
  if (typeof error === 'string') return { error: toolError(error).slice(0, 1000) + otherTimelineHint(args, context.getDoc()) };
  return ok === false ? { error: `${name} failed: ${toolError(JSON.stringify(result)).slice(0, 1000)}` } : withoutEditorAdvice(result);
};

/** Fields of answers that only name tools or actions this API does not have. */
const EDITOR_FIELDS = ['nextAction', 'personIsolation'];

function withoutEditorAdvice(result: object): object {
  return Array.isArray(result) ? result : Object.fromEntries(Object.entries(result).filter(([key]) => !EDITOR_FIELDS.includes(key)));
}

/** Runs a tool that only reads. */
export const executeInspectTool: RunTool = async (name, args, context) => {
  if (OWN_TOOLS[name]) return runOwnTool(name, args, context);
  const result = name === 'browse_library'
    ? await execLibraryTool(name, args, context, undefined, [REFUSED_CATEGORY])
    : await executeOfflineTool(name, args, context);
  if (result === null || typeof result !== 'object') return result;
  if ('error' in result) return { error: toolError(result.error) };
  return { ...withoutEditorAdvice(result), ...(name === 'read_captions' ? secondLanguage(args, context.getState()) : {}) };
};

/** What the lines of a second language have to translate, and whether those there are still fit. */
function secondLanguage(args: JsonObject, state: TimelineState): JsonObject {
  const requested = String(args.captionTrackId ?? args.captionsItemId ?? '').trim();
  const track = requested ? resolveTrackId(state, requested, 'caption') : defaultTrackId(state, 'caption');
  const captions = track ? captionsOnTrack(state, track) : state.captions;
  if (args.list === true || !captions?.enabled || captions.sourceEntries?.length) return {};
  const { bilingual, translation, translationLang } = captions;
  return {
    secondLanguage: {
      languageCode: bilingual && translation ? translationLang ?? null : null,
      stale: isTranslationStale(captions, state.items, state.fps),
      lines: captionLines(captions, state.items, state.fps),
      ...(bilingual && translation ? { translated: translation.map(({ text }) => text) } : {}),
    },
  };
}

/** What to say instead where the editor's own text describes things this API does not do. */
const TOOL_TEXT: Record<string, { readonly description: string; readonly omit?: readonly string[] }> = {
  edit_item: {
    description: 'Add, update and delete clips, effects, transitions and zooms in one atomic call. '
      + 'With adds you place a library entry (see browse_library), an asset of the project by assetId, or authored text and solid clips. '
      + 'With updates you move, trim, retime, crop and style a clip; always name it with itemId. '
      + 'Passing assetId to a file-backed clip swaps its media and keeps its place, length and look. '
      + 'A src must be one the project already uses. '
      + 'Entries run in the order adds, updates, deletes. Unknown fields are refused. '
      + 'fromFrame and startFrame mean the same. V1 is the bottom video track. '
      + 'Clips on one track cannot overlap: one that is added or moved to frames that are taken goes to the nearest free place, and the result says where it is. '
      + 'To show a title over a video, create a second video track with edit_track first. '
      + 'validateOnly checks the entries and changes nothing.',
    omit: ['projectId'],
  },
  manage_effects: {
    description: 'List, add, update or remove the visual effects and LUTs on one video or image clip. '
      + 'With action=list it returns every effect and its parameters, also in inspect. '
      + 'Zooms and transitions are placed with edit_item.',
    omit: ['sourceAssetId', 'personMode', 'excludeAccessories', 'backgroundColor'],
  },
  apply_script: {
    description: 'Commit an edited timeline.md from read_script back to the timeline. Any invalid row rejects the whole script. '
      + 'In an audio clip, strike words inside a [sN] row with ~~word~~ to cut them, and write deleted words back to restore them. '
      + 'A video clip plays on through its words and pauses: cut it with clean_script, which takes words in removeWords. '
      + 'Do not change spoken words. Strike or delete all rows of a clip to remove it, and reorder rows to reorder clips. '
      + 'Never write frame numbers: they follow from the order of the rows. Deleting a [gap Nf] row closes the gap. '
      + 'preview=true checks and reports without changing anything.',
  },
  edit_captions: {
    description: 'Turn captions on or off and edit their template, style, animation, layout, text and sources. '
      + 'Captions need a clip that already has a transcript. enable shows the words of one clip only, so for a video that clean_script cut into several clips use source_set {"mode":"timeline"} after it. '
      + 'These actions take their fields as JSON text in json: '
      + 'style {"fontFamily","sizePx","weight","color","textAlign","highlightColor","strokeColor","strokeWidth","background","textTransform","wordsPerPage","pacing":"phrase"|"word"}, with sizePx in pixels of the canvas. '
      + 'layout {"preset":"bottom-center","offsetXRatio","offsetYRatio","scale"} places all captions as one block. '
      + 'display_text {"overrides":[{"wordRef","text","hidden","forcePageBreak","clear"}]} changes single words, with wordRef from read_captions, or {"clearOverrides":true}. '
      + 'source_set {"mode":"timeline"} captions every clip with a transcript, {"sources":[{"itemId"}]} only these; source_add {"source":{"itemId"}}; source_remove {"itemId"}. '
      + 'source_update {"updates":[{"itemId","visible","anchor","style","trackOrder"}]} and positions {"positions":[{"itemId","anchor","offsetYRatio"}]} place and style one source; source_list shows them. '
      + 'layout_policy {"mode":"auto-stack"|"single-lane"} stacks the sources or shows one at a time. '
      + 'language_mode takes {"mode":"original"} or {"mode":"translation","languageCode"} for a translation the clip already has. '
      + 'bilingual {"languageCode","lines":[…]} shows a second language that you wrote, one text for each entry of secondLanguage.lines in read_captions. '
      + 'Its lines keep their times, so edit the clips first. '
      + 'preset_apply takes presetId or presetName of a look from list_caption_presets, in full. '
      + 'Captions are not moved away from faces here. '
      + `Templates: ${CAPTION_STYLES.map(({ id }) => id).join(', ')}.`,
  },
  read_project: {
    description: 'Read tracks, clips, markers, captions and media assets. '
      + 'Narrow it with view, timelineId, track, fromFrame/toFrame, itemId or assetId; '
      + 'an itemId or assetId that matches nothing gives an empty list. '
      + 'V1 is the bottom video track. Pass code:true with assetId for the source of a motion graphic.',
    omit: ['projectId'],
  },
};

/** Parts of descriptions that are not true here, or name tools this API does not have. */
const UNTRUE_TEXT = / — use manage_media_pool relink_asset to update pool \+ all clips| audio-fx,| A JSON string or object\.$| \(or locate a spot before delete_text\)| (?:Reads|Edits) the edit-session draft; pass editSessionId\.$/g;

interface ToolDescription extends JsonObject {
  readonly name: string;
  /** edit: a step of apply_edit or propose_edit. inspect: for inspect. */
  readonly kind: 'edit' | 'inspect';
  readonly description: string;
  readonly inputSchema: JsonObject;
}

function describe({ name, description = '', input_schema: schema }: AgentToolSchema): ToolDescription {
  const own = TOOL_TEXT[name];
  const omitted = ['editSessionId', ...(own?.omit ?? [])];
  const properties = Object.fromEntries(
    Object.entries((schema.properties ?? {}) as Record<string, JsonObject>)
      .filter(([key]) => !omitted.includes(key))
      .map(([key, property]) => [key, typeof property.description === 'string'
        ? { ...property, description: property.description.replaceAll(UNTRUE_TEXT, '') }
        : property]),
  );
  const refused = REFUSED_ACTIONS[name];
  if (refused) {
    const actions = (properties.action!.enum as string[]).filter((action) => !(action in refused));
    properties.action = { ...properties.action, enum: actions };
  }
  if (name === 'browse_library') {
    const categories = (properties.category!.enum as string[]).filter((category) => category !== REFUSED_CATEGORY);
    properties.category = { ...properties.category, enum: categories };
  }
  return {
    name,
    kind: (EDIT_TOOLS as readonly string[]).includes(name) ? 'edit' : 'inspect',
    description: own?.description ?? description.replaceAll(UNTRUE_TEXT, ''),
    inputSchema: {
      ...schema,
      properties,
      required: (schema.required ?? []).filter((key) => key !== 'editSessionId'),
    },
  };
}

/** Every tool a client may name, edit tools first, as this API accepts it. */
export function toolDescriptions(): ToolDescription[] {
  const own = Object.values(OWN_TOOLS).map(({ schema }) => schema);
  const schemas = new Map([...offlineExternalToolSchemas(), ...own].map((schema) => [schema.name, schema]));
  return [...EDIT_TOOLS, ...INSPECT_TOOLS].map((name) => describe(schemas.get(name)!));
}
