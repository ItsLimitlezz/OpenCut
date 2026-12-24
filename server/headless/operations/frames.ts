// Looking at a timeline or an asset. The work itself is in ../frames.ts.
import { defineOperation, type Operation } from '../contract.ts';
import { DEFAULT_IMAGES, type FramesArguments, LONG_EDGE, MAX_IMAGES, renderFrames } from '../frames.ts';
import { EXPECTED_REVISION, PROJECT_ID } from '../schema.ts';

export const frameOperations: readonly Operation[] = [
  defineOperation<FramesArguments>({
    name: 'render_frames',
    description: 'Look at a timeline, with captions, effects and transitions as an export has them, or at one asset. '
      + 'Returns JPEG images of single frames. Where there is no picture, the image shows a dark checkerboard, as an export does.',
    scope: 'read',
    access: 'project',
    mutates: false,
    inputSchema: {
      type: 'object',
      properties: {
        projectId: PROJECT_ID,
        expectedRevision: {
          ...EXPECTED_REVISION,
          description: 'Show only this revision; fails with stale_revision when the project has moved on. Default: the current one, which the reply names.',
        },
        timelineId: { type: 'string', minLength: 1, maxLength: 200, description: 'Timeline to show. Default: the active one.' },
        assetId: { type: 'string', minLength: 1, maxLength: 200, description: 'Show this asset alone instead of a timeline. Its frames count from the start of the file, at the frame rate of the project.' },
        frames: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          uniqueItems: true,
          items: { type: 'integer', minimum: 0 },
          description: `Frames to show, counted from 0. Default: ${DEFAULT_IMAGES} spread over the whole length, or 1 for a picture.`,
        },
        seconds: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          uniqueItems: true,
          items: { type: 'number', minimum: 0 },
          description: 'Times to show, instead of frames. Each one becomes the nearest frame.',
        },
        longEdge: {
          type: 'integer',
          minimum: LONG_EDGE.minimum,
          maximum: LONG_EDGE.maximum,
          description: `Longer side of the images in pixels. Default ${LONG_EDGE.default}. They are never larger than the original.`,
        },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    run: renderFrames,
  }),
];
