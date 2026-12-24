// Handheld timeline measures. The playhead is fixed in the middle and the content slides under it,
// so everything is placed relative to one frame at the centre instead of a scroll position.
import {
  MIN_TIME_ZOOM, PX_PER_FRAME, TIMELINE_OVERSCAN_PX, type TimelineFrameWindow,
} from '../../components/timeline/timelineUtil';

/** Smallest comfortable touch target. */
export const TOUCH_TARGET = 44;
export const HH_RULER_H = TOUCH_TARGET;
export const HH_ROW_H = 48;
/** Track labels float over the left edge and never take a touch. */
export const HH_HEAD_W = 44;
/** Default scale: about 35 seconds across the ROG Ally screen. */
const DEFAULT_PX_PER_SECOND = 36;

/** Content may drift this far from the rendered centre before React renders the next stretch. */
export const RECENTER_PX = TIMELINE_OVERSCAN_PX / 2;
/** The live zoom is a CSS scale; outside this range clips are laid out again at the real scale. */
export const LIVE_SCALE_MIN = 0.8;
export const LIVE_SCALE_MAX = 1.25;

export function defaultHandheldZoom(fps: number): number {
  return Math.max(MIN_TIME_ZOOM, DEFAULT_PX_PER_SECOND / (Math.max(1, fps) * PX_PER_FRAME));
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
