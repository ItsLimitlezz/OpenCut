// Saving a caption look, to use it again later in the same project. These are not steps of an
// edit: a preset would stay even if the edit that made it failed or was turned down.
import { randomUUID } from 'node:crypto';
import { captionsOnTrack, defaultTrackId, resolveTrackId } from '../../../src/editor/types.ts';
import { captionPresets, changeCaptionPresets, storeCaptionPreset, type ProjectCaptionPreset } from '../caption-presets.ts';
import { ApiError, defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { PROJECT_ID, recordId } from '../schema.ts';
import { requireProject } from '../transaction.ts';

const PRESET_ID = recordId('Preset id from list_caption_presets.');
const NAME = { type: 'string', pattern: '\\S', maxLength: 100, description: 'Name of the preset, unique in the project.' };

const shown = ({ projectId: _projectId, ...preset }: ProjectCaptionPreset): JsonObject => preset;

async function requirePreset(projectId: string, presetId: string): Promise<ProjectCaptionPreset> {
  const preset = await captionPresets.read(projectId, presetId);
  if (!preset) throw new ApiError('not_found', `No caption preset ${presetId} in this project. list_caption_presets shows them.`);
  return preset;
}

export const captionPresetOperations: readonly Operation[] = [
  defineOperation<{ projectId: string }>({
    name: 'list_caption_presets',
    description: 'List the saved caption looks of a project, newest first. Apply one with the edit step edit_captions action=preset_apply.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run({ projectId }) {
      return { projectId, presets: (await captionPresets.list(projectId)).map(shown) };
    },
  }),
  defineOperation<{ projectId: string; name: string; timelineId?: string; captionTrackId?: string }>({
    name: 'save_caption_preset',
    description: 'Save how the captions of a project look now, that is their template, style, pacing and animation, under a name. The project itself does not change.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        name: NAME,
        timelineId: { type: 'string', minLength: 1, maxLength: 200, description: 'Timeline whose captions to save. Default: the active one.' },
        captionTrackId: { type: 'string', minLength: 1, maxLength: 200, description: 'Caption track, by alias or id. Default: the first one.' },
      },
      required: ['projectId', 'name'],
      additionalProperties: false,
    },
    async run({ projectId, name, timelineId, captionTrackId }) {
      const { doc } = await requireProject(projectId);
      const timeline = doc.timelines.find(({ id }) => id === (timelineId ?? doc.activeTimelineId));
      if (!timeline) throw new ApiError('not_found', `No timeline ${timelineId ?? ''} in this project.`);
      const trackId = captionTrackId ? resolveTrackId(timeline, captionTrackId, 'caption') : defaultTrackId(timeline, 'caption');
      if (captionTrackId && !trackId) throw new ApiError('not_found', `No caption track ${captionTrackId} on this timeline.`);
      const captions = trackId ? captionsOnTrack(timeline, trackId) : timeline.captions;
      if (!captions) throw new ApiError('invalid_request', 'There are no captions here to save the look of. Turn them on with edit_captions action=enable first.');
      // Without a motion preset, applying the look would keep the motion that the captions have then.
      const { template, styleOverride, pacing, motionPreset = 'none' } = captions;
      const preset = await storeCaptionPreset(projectId, async () => ({
        id: randomUUID(), projectId, name: name.trim(), createdAt: Date.now(), template, styleOverride, pacing, motionPreset,
      }));
      return { projectId, preset: shown(preset) };
    },
  }),
  defineOperation<{ projectId: string; presetId: string; name: string }>({
    name: 'rename_caption_preset',
    description: 'Give a saved caption look another name.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, presetId: PRESET_ID, name: NAME },
      required: ['projectId', 'presetId', 'name'],
      additionalProperties: false,
    },
    async run({ projectId, presetId, name }) {
      const preset = await storeCaptionPreset(projectId, async () => ({ ...await requirePreset(projectId, presetId), name: name.trim() }));
      return { projectId, preset: shown(preset) };
    },
  }),
  defineOperation<{ projectId: string; presetId: string }>({
    name: 'delete_caption_preset',
    description: 'Delete a saved caption look. Captions that use it keep their look.',
    scope: 'edit',
    access: 'project',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, presetId: PRESET_ID },
      required: ['projectId', 'presetId'],
      additionalProperties: false,
    },
    run: ({ projectId, presetId }) => changeCaptionPresets(projectId, async () => {
      const preset = await requirePreset(projectId, presetId);
      await captionPresets.remove(projectId, presetId);
      return { projectId, deleted: shown(preset) };
    }),
  }),
];
