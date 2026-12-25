// Handheld timeline measures. The playhead is fixed in the middle and the content slides under it,
// so everything is placed relative to one frame at the centre instead of a scroll position.
import {
  MIN_TIME_ZOOM, PX_PER_FRAME, TIMELINE_OVERSCAN_PX, type TimelineFrameWindow,
} from '../../components/timeline/timelineUtil';

/** Smallest comfortable touch target. Sizes are in rem, which grows with the layout in windows wider than 1280 px. */
export const TOUCH_TARGET = '2.75rem';
export const HH_RULER_H = TOUCH_TARGET;
export const HH_ROW_H = '3rem';
/** Centres a clip in its row. */
export const CLIP_TOP = '.125rem';
/** Track labels float over the left edge and never take a touch. */
export const HH_HEAD_W = TOUCH_TARGET;
/** The same sizes where code needs pixels. */
export const inPixels = (size: string, remPx: number): number => parseFloat(size) * remPx;
export const measureRem = (): number => parseFloat(getComputedStyle(document.documentElement).fontSize);
/** Default scale at 16 px per rem: about 35 seconds across the ROG Ally screen. */
const DEFAULT_PX_PER_SECOND = 36;

/** Content may drift this far from the rendered centre before React renders the next stretch. */
export const RECENTER_PX = TIMELINE_OVERSCAN_PX / 2;
/** The live zoom is a CSS scale; outside this range clips are laid out again at the real scale. */
export const LIVE_SCALE_MIN = 0.8;
export const LIVE_SCALE_MAX = 1.25;

/** A clip or caption narrower than this shows only its colour: padding alone would make it wider than it is. */
export const NARROW_PX = 24;
/** Narrower than this nobody can hit it, and a long timeline zoomed out has thousands. */
const SLIVER_PX = 4;

interface Block { startFrame: number; durationInFrames: number }
export interface SliverRun<T> { first: T; endFrame: number }

/** Separates the blocks worth an element of their own from runs of slivers that share one. */
export function foldSlivers<T extends Block>(
  blocks: readonly T[], pxPerFrame: number, keep: (block: T) => boolean = () => false,
): { wide: T[]; runs: SliverRun<T>[] } {
  const wide: T[] = [];
  const runs: SliverRun<T>[] = [];
  let run: SliverRun<T> | null = null;
  for (const block of [...blocks].sort((a, b) => a.startFrame - b.startFrame)) {
    if (block.durationInFrames * pxPerFrame >= SLIVER_PX || keep(block)) {
      wide.push(block);
      run = null;
      continue;
    }
    const endFrame = block.startFrame + block.durationInFrames;
    // A gap of a pixel still shows as one.
    if (run && (block.startFrame - run.endFrame) * pxPerFrame < 1) run.endFrame = Math.max(run.endFrame, endFrame);
    else runs.push(run = { first: block, endFrame });
  }
  return { wide, runs };
}

export function defaultHandheldZoom(fps: number, remPx: number): number {
  return Math.max(MIN_TIME_ZOOM, DEFAULT_PX_PER_SECOND * (remPx / 16) / (Math.max(1, fps) * PX_PER_FRAME));
}

/**
 * Frames to render around `centerFrame`. Wide enough that neither drifting by RECENTER_PX nor
 * shrinking to LIVE_SCALE_MIN shows an unrendered edge.
 */
export function centeredFrameWindow(centerFrame: number, width: number, pxPerFrame: number): TimelineFrameWindow {
  const reach = (width / 2 / LIVE_SCALE_MIN + TIMELINE_OVERSCAN_PX) / Math.max(0.001, pxPerFrame);
  const startFrame = Math.max(0, Math.floor(centerFrame - reach));
  return { startFrame, endFrame: Math.max(startFrame + 1, Math.ceil(centerFrame + reach)) };
}
