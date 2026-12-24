// STUB: replaced by the timeline package (src/handheld/timeline). Shows the desktop timeline.
import { useImperativeHandle, type Ref } from 'react';
import { Timeline } from '../../components/timeline/Timeline';
import type { TimelineProps } from '../../components/timeline/timelineTypes';
import type { Drag } from '../../components/timeline/timelineUtil';
import { invokeAction } from '../../shortcuts/actionRegistry';

export interface HandheldTimelineControl {
  split(): void;
  beginTrim(edge: 'left' | 'right'): void;
  nudge(frames: number): void;
  commit(): void;
  cancel(): void;
  zoomBy(factor: number): void;
  shuttle(value: number): void;
  scrollTracks(dy: number): void;
}

const none = () => undefined;

export function HandheldTimeline({ onTrimChange, controlRef, ...props }: TimelineProps & {
  onTrimChange(drag: Drag | null): void;
  controlRef: Ref<HandheldTimelineControl>;
}) {
  useImperativeHandle(controlRef, () => ({
    split: () => { invokeAction('split'); }, nudge: none, commit: () => onTrimChange(null), cancel: () => onTrimChange(null),
    beginTrim: (edge) => {
      const item = props.state.items[0]!;
      onTrimChange({ id: item.id, mode: `trim-${edge}`, deltaF: 0, baseStart: item.startFrame, baseDur: item.durationInFrames, baseTrack: item.track } as Drag);
    },
    zoomBy: (factor) => props.shortcutApiRef?.current?.zoomBy(factor), shuttle: none, scrollTracks: none,
  }));
  return <Timeline {...props} />;
}
