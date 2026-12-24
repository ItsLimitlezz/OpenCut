// Still images of a timeline or an asset, drawn by the composition that also makes the exports.
// Nothing of them is stored: the caller waits for them, and the render ends when the caller leaves.
import { setTimeout as delay } from 'node:timers/promises';
import { evenMidpoints } from '../../src/agent/tools/frames-pick.ts';
import { assetPreviewState } from '../../src/editor/assetPreview.ts';
import { resolveTimelineRenderPlan } from '../../src/editor/sequenceGraph.ts';
import { captionTrackEntries, isVisualItemKind, type ProjectDoc, type Timeline, type TimelineState } from '../../src/editor/types.ts';
import { TaskLimiter } from '../task-limiter.ts';
import { ApiError, serviceStopping, type JsonObject, type OperationContext, type ResultImage } from './contract.ts';
import { storageFailure } from './dispatch.ts';
import { exportRefusal } from './kinds/export.ts';
import { requireProject, requireRevision } from './transaction.ts';

export const MAX_IMAGES = 12;
export const DEFAULT_IMAGES = 4;
export const LONG_EDGE = { minimum: 160, default: 640, maximum: 1024 };
/** Of one key, the running one included. With a queue that is first come, first served, one key cannot block it for the others. */
const MAX_UNFINISHED = 8;
const RENDER_LIMIT_MINUTES = 5;
const STOP_WAIT_MS = 5000;

export interface FramesArguments {
  readonly projectId: string;
  readonly expectedRevision?: string;
  readonly timelineId?: string;
  readonly assetId?: string;
  readonly frames?: readonly number[];
  readonly seconds?: readonly number[];
  readonly longEdge?: number;
}

/** What the renderer gets, and how to speak of it. */
interface Subject {
  readonly state: TimelineState;
  readonly project?: ProjectDoc;
  readonly timelineId?: string;
  readonly durationInFrames: number;
  /** One picture that does not change. */
  readonly still?: boolean;
  readonly name: string;
}

interface StillsInput extends Pick<Subject, 'state' | 'project' | 'timelineId'> {
  readonly frames: readonly number[];
  readonly longEdge: number;
  readonly signal: AbortSignal;
}
type RenderStills = (input: StillsInput) => Promise<ReadonlyArray<{ readonly frame: number; readonly base64: string }>>;

// Loads Remotion, so only once somebody asks for a picture.
let renderStills: RenderStills = async (input) => (await import('../plugins/export-rendering.ts')).renderTimelineStills(input);

/** For the verify, which keeps everything real except the rendering. Returns the previous one. */
export function replaceStillRenderer(renderer: RenderStills): RenderStills {
  const previous = renderStills;
  renderStills = renderer;
  return previous;
}

/** Each render opens a browser and may load large media, so there is one at a time. Exports have their own turns. */
const turns = new TaskLimiter(1);
/** The requests that are waiting or being rendered, each with the way to stop it. */
const unfinished = new Map<AbortController, { readonly caller: string; readonly work: Promise<JsonObject> }>();
let stopping = false;

function timelineSubject(doc: ProjectDoc, timelineId = doc.activeTimelineId): Subject {
  const timeline = doc.timelines.find(({ id }) => id === timelineId);
  if (!timeline) throw new ApiError('not_found', `No timeline ${timelineId} in this project.`);
  if (!timeline.items.length) throw new ApiError('export_rejected', 'This timeline is empty. Add a clip before looking at it.');
  if (!hasPicture(timeline)) {
    throw new ApiError(
      'export_rejected',
      'There is nothing to see on this timeline: it has only sound, or its picture tracks are hidden. Show a track, or add a clip with a picture or captions.',
    );
  }
  const { durationInFrames } = resolveTimelineRenderPlan(doc, timeline.id);
  return { state: timeline, project: doc, timelineId: timeline.id, durationInFrames, name: 'this timeline' };
}

function hasPicture(timeline: Timeline): boolean {
  return timeline.items.some(({ kind, track }) => isVisualItemKind(kind) && !timeline.tracks?.[track]?.hidden)
    || captionTrackEntries(timeline).some(({ captions }) => captions?.enabled)
    || Boolean(timeline.watermark?.enabled);
}

function assetSubject(doc: ProjectDoc, assetId: string): Subject {
  const asset = doc.assets.find(({ id }) => id === assetId);
  if (!asset) throw new ApiError('not_found', `No asset ${assetId} in this project.`);
  if (['audio', 'document', 'file'].includes(asset.kind)) {
    throw new ApiError('export_rejected', `This asset has no picture. Its kind is "${asset.kind}".`);
  }
  // Assets are counted at the frame rate of the project, so their frames are what edit_item takes as sourceStartFrame.
  const timeline = doc.timelines.find(({ id }) => id === doc.activeTimelineId) ?? doc.timelines[0]!;
  const state = assetPreviewState(timeline, asset);
  return {
    state,
    durationInFrames: state.items[0]!.durationInFrames,
    still: asset.kind === 'image' || asset.kind === 'svg',
    name: 'this asset',
  };
}

function framesOf({ durationInFrames, state: { fps }, still, name }: Subject, { frames, seconds }: FramesArguments): number[] {
  if (frames && seconds) throw new ApiError('invalid_request', 'Give frames or seconds, not both.');
  const nearest = (time: number): number => {
    const frame = Math.round(time * fps);
    // The last half frame would round to one that does not exist, but the time is still inside.
    return frame === durationInFrames && time * fps < durationInFrames ? frame - 1 : frame;
  };
  const chosen = frames ?? seconds?.map(nearest) ?? evenMidpoints(durationInFrames, still ? 1 : DEFAULT_IMAGES);
  // The renderer would show the last frame instead, and the caller would take it for the one it asked for.
  const outside = chosen.find((frame) => frame >= durationInFrames);
  if (outside !== undefined) {
    throw new ApiError(
      'invalid_request',
      `Frame ${outside} is past the end: ${name} has the frames 0 to ${durationInFrames - 1}, at ${fps} per second.`,
    );
  }
  return [...new Set(chosen)];
}

async function render(request: FramesArguments, controller: AbortController): Promise<JsonObject> {
  const { projectId, expectedRevision, timelineId, assetId, longEdge = LONG_EDGE.default } = request;
  if (timelineId !== undefined && assetId !== undefined) {
    throw new ApiError('invalid_request', 'Give timelineId or assetId, not both.');
  }
  const { signal } = controller;
  const { doc, revision } = expectedRevision === undefined
    ? await requireProject(projectId)
    : await requireRevision(projectId, expectedRevision);
  let release: (() => void) | undefined;
  let limit: NodeJS.Timeout | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const subject = assetId === undefined ? timelineSubject(doc, timelineId) : assetSubject(doc, assetId);
    const { state, project, durationInFrames } = subject;
    const frames = framesOf(subject, request);
    release = await turns.acquire(signal);
    limit = setTimeout(() => controller.abort(new ApiError(
      'unavailable',
      `Rendering took more than ${RENDER_LIMIT_MINUTES} minutes and was stopped. Ask for fewer or smaller images.`,
    )), RENDER_LIMIT_MINUTES * 60_000);
    const { acceptExportSubmission } = await import('../plugins/export-submission.ts');
    // One frame, because this also checks that the disk has room for everything in the range.
    const accepted = await acceptExportSubmission(
      { state, project, timelineId: subject.timelineId, startFrame: 0, endFrameExclusive: 1 },
      { signal },
    );
    cleanup = accepted.cleanup;
    const stills = await renderStills({
      state: accepted.plan.state,
      project: accepted.plan.project,
      timelineId: accepted.plan.timelineId,
      frames,
      longEdge: Math.min(longEdge, Math.max(state.width, state.height)),
      signal,
    }).catch((error: unknown) => {
      // The caller hears only its first line.
      if (!signal.aborted) console.error('[headless] could not render still images:', error);
      throw error;
    });
    const images: ResultImage[] = stills.map(({ frame, base64 }) => ({ frame, mediaType: 'image/jpeg', data: base64 }));
    return {
      projectId,
      revision,
      ...(assetId === undefined ? { timelineId: subject.timelineId } : { assetId }),
      fps: state.fps,
      durationInFrames,
      images,
    };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    // The dispatcher has the words for a full disk or a busy database.
    if (error instanceof ApiError || storageFailure(error)) throw error;
    throw exportRefusal(error);
  } finally {
    clearTimeout(limit);
    await cleanup?.().catch((error: unknown) => console.error('[headless] could not remove temporary media of still images:', error));
    release?.();
  }
}

/** Resolves with the images as JSON. Rejects once the render has really stopped. */
export async function renderFrames(request: FramesArguments, { principal, signal }: OperationContext): Promise<JsonObject> {
  if (stopping) throw serviceStopping();
  const caller = principal.id;
  if ([...unfinished.values()].filter((entry) => entry.caller === caller).length >= MAX_UNFINISHED) {
    throw new ApiError('conflict', `This key already waits for ${MAX_UNFINISHED} calls of render_frames. Try again when one has answered.`);
  }
  const controller = new AbortController();
  const leave = () => controller.abort(new ApiError('unavailable', 'The request was cancelled.'));
  signal.addEventListener('abort', leave, { once: true });
  if (signal.aborted) leave();
  const work = render(request, controller);
  unfinished.set(controller, { caller, work });
  try {
    return await work;
  } finally {
    unfinished.delete(controller);
    signal.removeEventListener('abort', leave);
  }
}

export function startFrames(): void {
  stopping = false;
}

/** End every render on shutdown and begin no other. Their browsers must not outlive the service. */
export async function stopFrames(): Promise<void> {
  stopping = true;
  for (const controller of unfinished.keys()) controller.abort(serviceStopping());
  const ended = Promise.allSettled([...unfinished.values()].map(({ work }) => work));
  await Promise.race([ended, delay(STOP_WAIT_MS, undefined, { ref: false })]);
}
