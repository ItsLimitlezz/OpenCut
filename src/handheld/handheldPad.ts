import type { RefObject } from 'react';
import type { PlayerRef } from '@remotion/player';
import { invokeAction } from '../shortcuts/actionRegistry';
import type { TimelineShortcutApi } from '../shortcuts/timelineApi';
import type { PadContext } from './gamepad/padActions';
import type { HandheldTimelineControl } from './timeline/HandheldTimeline';
import type { PadTarget } from './padRouter';
import { handheldScale } from './uiMode';

/** Moving the playhead by hand should land on a frame, not race past it; the triggers are for distance. */
const JOG_SHARE = 0.35;
/** Full deflection doubles the zoom in about a third of a second. */
const ZOOM_PER_SECOND = 1.8;
const TRACK_PIXELS_PER_SECOND = 840;
/** For the desktop timeline, which has no shuttle of its own. */
const DESKTOP_FRAMES_PER_SECOND = 360;

export interface PadHost {
  readonly context: PadContext;
  readonly control: RefObject<HandheldTimelineControl | null>;
  readonly shortcutApi: RefObject<TimelineShortcutApi | null> | undefined;
  readonly player: RefObject<PlayerRef | null>;
  readonly closeSheet: () => void;
  readonly stepSheet: (direction: 1 | -1) => void;
  readonly openMenu: () => void;
  readonly openQuickMenu: () => void;
  readonly openClipMenu: () => void;
}

/** The part of a frame a light push has moved the desktop playhead by so far; rounded away, it would never move. */
let pendingFrames = 0;

function movePlayhead(host: PadHost, value: number, elapsedMs: number): void {
  const control = host.control.current;
  if (control) return control.shuttle(value);
  const api = host.shortcutApi?.current;
  if (!api) return;
  if (host.player.current?.isPlaying()) host.player.current.pause();
  pendingFrames += value * DESKTOP_FRAMES_PER_SECOND * elapsedMs / 1000;
  const frames = Math.trunc(pendingFrames);
  if (!frames) return;
  pendingFrames -= frames;
  api.seekTo(api.getPlayhead() + frames);
}

/** What the controller does in the editor once the input package has passed on it. `read` returns the current host. */
export function editorPadTarget(read: () => PadHost): PadTarget {
  const actions: Record<string, (value: number, host: PadHost, elapsedMs: number) => void> = {
    back: (_, host) => host.closeSheet(),
    'sheet-prev': (_, host) => host.stepSheet(-1),
    'sheet-next': (_, host) => host.stepSheet(1),
    'all-actions': (_, host) => host.openMenu(),
    'quick-menu': (_, host) => host.openQuickMenu(),
    'context-menu': (_, host) => host.openClipMenu(),
    split: (_, host) => { if (host.control.current) host.control.current.split(); else invokeAction('split', undefined, 'toolbar'); },
    'trim-commit': (_, host) => host.control.current?.commit(),
    'trim-cancel': (_, host) => host.control.current?.cancel(),
    'trim-back': (_, host) => host.control.current?.nudge(-1),
    'trim-fwd': (_, host) => host.control.current?.nudge(1),
    jog: (value, host, elapsedMs) => movePlayhead(host, value * JOG_SHARE, elapsedMs),
    shuttle: (value, host, elapsedMs) => movePlayhead(host, value, elapsedMs),
    zoom: (value, host, elapsedMs) => {
      const factor = Math.exp(value * ZOOM_PER_SECOND * elapsedMs / 1000);
      if (host.control.current) host.control.current.zoomBy(factor);
      else host.shortcutApi?.current?.zoomBy(factor);
    },
    tracks: (value, host, elapsedMs) => host.control.current?.scrollTracks(value * TRACK_PIXELS_PER_SECOND * handheldScale() * elapsedMs / 1000),
  };
  return {
    context: () => read().context,
    run: (action, value, elapsedMs) => {
      const own = actions[action];
      if (own) own(value, read(), elapsedMs);
      else invokeAction(action, undefined, 'toolbar');
    },
    rest: () => {
      pendingFrames = 0;
      read().control.current?.shuttle(0);
    },
    disconnect: () => read().player.current?.pause(),
  };
}
