import type { RefObject } from 'react';
import type { PlayerRef } from '@remotion/player';
import { invokeAction } from '../shortcuts/actionRegistry';
import type { TimelineShortcutApi } from '../shortcuts/timelineApi';
import type { HandheldTimelineControl, PadContext } from './deps';
import type { PadTarget } from './padRouter';

/** Moving the playhead by hand should land on a frame, not race past it; the triggers are for distance. */
const JOG_SHARE = 0.35;
/** Zoom per poll at full deflection: doubles in about a third of a second. */
const ZOOM_PER_POLL = 0.03;
const TRACK_PIXELS_PER_POLL = 14;
/** Frames per poll in the desktop timeline, which has no shuttle of its own. */
const DESKTOP_FRAMES_PER_POLL = 6;

export interface PadHost {
  readonly context: PadContext;
  readonly control: RefObject<HandheldTimelineControl | null>;
  readonly shortcutApi: RefObject<TimelineShortcutApi | null> | undefined;
  readonly player: RefObject<PlayerRef | null>;
  readonly closeSheet: () => void;
  readonly stepSheet: (direction: 1 | -1) => void;
  readonly openMenu: () => void;
  readonly toggleQuickMenu: () => void;
  readonly openClipMenu: () => void;
}

function movePlayhead(host: PadHost, value: number): void {
  const control = host.control.current;
  if (control) return control.shuttle(value);
  const api = host.shortcutApi?.current;
  api?.seekTo(Math.round(api.getPlayhead() + value * DESKTOP_FRAMES_PER_POLL));
}

/** What the controller does in the editor once the input package has passed on it. `read` returns the current host. */
export function editorPadTarget(read: () => PadHost): PadTarget {
  const actions: Record<string, (value: number, host: PadHost) => void> = {
    back: (_, host) => host.closeSheet(),
    'sheet-prev': (_, host) => host.stepSheet(-1),
    'sheet-next': (_, host) => host.stepSheet(1),
    'all-actions': (_, host) => host.openMenu(),
    'quick-menu': (_, host) => host.toggleQuickMenu(),
    'context-menu': (_, host) => host.openClipMenu(),
    split: (_, host) => { if (host.control.current) host.control.current.split(); else invokeAction('split', undefined, 'toolbar'); },
    'trim-commit': (_, host) => host.control.current?.commit(),
    'trim-cancel': (_, host) => host.control.current?.cancel(),
    'trim-back': (_, host) => host.control.current?.nudge(-1),
    'trim-fwd': (_, host) => host.control.current?.nudge(1),
    jog: (value, host) => movePlayhead(host, value * JOG_SHARE),
    shuttle: (value, host) => movePlayhead(host, value),
    zoom: (value, host) => {
      const factor = Math.exp(value * ZOOM_PER_POLL);
      if (host.control.current) host.control.current.zoomBy(factor);
      else host.shortcutApi?.current?.zoomBy(factor);
    },
    tracks: (value, host) => host.control.current?.scrollTracks(value * TRACK_PIXELS_PER_POLL),
  };
  return {
    context: () => read().context,
    run: (action, value) => {
      const own = actions[action];
      if (own) own(value, read());
      else invokeAction(action, undefined, 'toolbar');
    },
    rest: () => read().control.current?.shuttle(0),
    disconnect: () => read().player.current?.pause(),
  };
}
