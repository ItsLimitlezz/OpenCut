// Finding and creating projects, and reading what one holds.
import type { MediaAsset } from '../../../src/editor/types.ts';
import { createExternalProject, listExternalProjects } from '../../external-agent/projects.ts';
import { isTranscribed } from '../attach-transcript.ts';
import { defineOperation, type JsonObject, type Operation } from '../contract.ts';
import { PAGE, page, type PageArguments, PROJECT_ID } from '../schema.ts';
import { TIMELINE_PROPERTIES, timelineView, type TimelineArguments } from '../timeline-view.ts';
import { requireProject } from '../transaction.ts';

interface NewProject {
  readonly name: string;
  readonly description?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
}

/** Named fields only: an asset also holds its host path, its address and template code. */
function assetView(asset: MediaAsset): JsonObject {
  const rate = asset.sourceTimecode?.frameRate;
  return {
    id: asset.id,
    name: asset.name,
    kind: asset.kind,
    durationInFrames: asset.durationInFrames,
    width: asset.width,
    height: asset.height,
    fps: rate && rate.numerator / rate.denominator,
    sizeBytes: asset.sourceSize,
    sourcePage: asset.sourcePage,
    ...(isTranscribed(asset) ? { transcribed: true } : {}),
  };
}

export const projectOperations: readonly Operation[] = [
  defineOperation<PageArguments>({
    name: 'list_projects',
    description: 'List the projects this key can use, most recently changed first.',
    scope: 'read',
    access: 'open',
    mutates: false,
    inputSchema: { type: 'object', properties: PAGE, additionalProperties: false },
    async run(args, { principal }) {
      const visible = (await listExternalProjects())
        .filter(({ id }) => (principal.projectId === undefined || id === principal.projectId) && principal.projectIds?.has(id) !== false);
      const { entries, nextOffset } = page(visible, args);
      return {
        projects: entries.map(({ id, name, description, updatedAt }) => ({ id, name, description, updatedAt })),
        nextOffset,
      };
    },
  }),
  defineOperation<NewProject>({
    name: 'create_project',
    description: 'Create an empty project with one timeline and one video track. Sending this twice creates two projects.',
    scope: 'create',
    access: 'library',
    mutates: true,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', pattern: '\\S', maxLength: 200, description: 'Name shown in the project list.' },
        description: { type: 'string', maxLength: 2000, description: 'What the project is about.' },
        width: { type: 'number', minimum: 1, description: 'Picture width in pixels, rounded to a whole number. Default 1920.' },
        height: { type: 'number', minimum: 1, description: 'Picture height in pixels, rounded to a whole number. Default 1080.' },
        fps: { type: 'number', minimum: 1, description: 'Frames per second, rounded to a whole number. Default 30.' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async run({ name, description, width, height, fps }) {
      const project = await createExternalProject({
        name, description, compositionWidth: width, compositionHeight: height, fps,
      }, 'Sequence 1');
      const { revision } = await requireProject(project.id);
      return { projectId: project.id, name: project.name, revision };
    },
  }),
  defineOperation<{ readonly projectId: string } & TimelineArguments>({
    name: 'read_timeline',
    description: 'Read a timeline: its tracks, clips and transitions, and the revision to send with the next edit.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, ...TIMELINE_PROPERTIES },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run(args) {
      const { projectId } = args;
      const [{ doc, revision }, projects] = await Promise.all([requireProject(projectId), listExternalProjects()]);
      const name = projects.find(({ id }) => id === projectId)?.name;
      return { projectId, name, revision, ...timelineView(doc, args) };
    },
  }),
  defineOperation<{ readonly projectId: string } & PageArguments>({
    name: 'list_assets',
    description: 'List the media a project can use, in the order it was added. durationInFrames counts project frames. transcribed says that start_transcription has stored the words of an asset.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: { projectId: PROJECT_ID, ...PAGE },
      required: ['projectId'],
      additionalProperties: false,
    },
    async run(args) {
      const { doc, revision } = await requireProject(args.projectId);
      const { entries, nextOffset } = page(doc.assets, args);
      return { projectId: args.projectId, revision, assets: entries.map(assetView), nextOffset };
    },
  }),
];
