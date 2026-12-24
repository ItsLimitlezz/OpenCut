// Caption cues copied on the timeline, pasted as a new caption track at the playhead.
import { useRef, type RefObject } from 'react';
import { resolveCaptionSelection, type CaptionSelectionRef } from '../../captions/captionSelection';
import {
  createCaptionTimelineClipboard, createCaptionTrackFromClipboard,
  type CaptionTimelineClipboard,
} from '../../captions/captionTimelineClipboard';
import type { EditorCommands } from '../../editor/store';
import type { TimelineState } from '../../editor/types';

export function useCaptionClipboard({ state, commands, selectedCaptions, playheadRef, t }: {
  state: TimelineState;
  commands: EditorCommands;
  selectedCaptions: CaptionSelectionRef[];
  playheadRef: RefObject<number>;
  t: (text: string) => string;
}) {
  const captionClipboardRef = useRef<CaptionTimelineClipboard | null>(null);
  const copyCaptionSelections = (selections = selectedCaptions): boolean => {
    const clipboard = createCaptionTimelineClipboard(selections.flatMap((selection) => {
      const cue = resolveCaptionSelection(state, selection)?.target.cue;
      return cue ? [{ text: cue.text, start: cue.start, end: cue.end }] : [];
    }));
    if (!clipboard) return false;
    captionClipboardRef.current = clipboard;
    return true;
  };
  const pasteCaptionClipboard = (): boolean => {
    const captions = createCaptionTrackFromClipboard(
      captionClipboardRef.current,
      playheadRef.current * 1000 / state.fps,
    );
    if (!captions) return false;
    const trackId = `track_${crypto.randomUUID()}`;
    commands.batch([
      { type: 'track.create', track: { id: trackId, kind: 'caption', name: t('复制字幕') } },
      { type: 'setCaptions', captions, track: trackId },
    ], t('粘贴字幕'));
    return true;
  };
  return { copyCaptionSelections, pasteCaptionClipboard };
}
