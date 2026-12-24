import { memo, useMemo } from 'react';
import { captionPageSelection } from '../../captions/captionPageSelection';
import { captionSelectionKey, type CaptionSelectionRef } from '../../captions/captionSelection';
import { captionPages } from '../../captions/exportCaptions';
import type { CaptionsData } from '../../captions/types';
import { manualCueTargets } from '../../captions/useCaptionCueGestures';
import { intersectFrameRange, type TimelineFrameWindow } from '../../components/timeline/timelineUtil';
import type { TimelineItem, TrackId } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { HH_ROW_H, TOUCH_TARGET } from './handheldTimelineGeometry';

export const HandheldCaptionLane = memo(function HandheldCaptionLane({
  trackId, captions, items, fps, px, visibleWindow, locked, selectedCaptions, onSelect,
}: {
  trackId: TrackId;
  captions: CaptionsData | null;
  items: TimelineItem[];
  fps: number;
  px: number;
  visibleWindow: TimelineFrameWindow;
  locked: boolean;
  selectedCaptions: readonly CaptionSelectionRef[];
  onSelect: (selection: CaptionSelectionRef) => void;
}) {
  const t = useT();
  const pages = useMemo(() => (captions ? captionPages(captions, items, fps) : []), [captions, fps, items]);
  const targets = useMemo(() => manualCueTargets(captions), [captions]);
  const selectedKeys = selectedCaptions.map(captionSelectionKey);
  if (!pages.length) return <span className="cc-caption-track-empty" style={{ left: 60 }}>{t('字幕轨道为空')}</span>;
  return (
    <div style={{ position: 'absolute', inset: 0, opacity: !captions?.enabled ? 0.4 : locked ? 0.75 : 1 }}>
      {pages.map((page, index) => {
        const startFrame = Math.max(0, Math.round(page.start * fps / 1000));
        const durationInFrames = Math.max(2, Math.round((page.end - page.start) * fps / 1000));
        if (!intersectFrameRange(startFrame, durationInFrames, visibleWindow)) return null;
        const selection = captionPageSelection(page, trackId, captions, items, fps, targets);
        const selected = !!selection && selectedKeys.includes(captionSelectionKey(selection));
        const text = page.words.map((word) => word.text.trim()).filter(Boolean).join(' ');
        return (
          <button key={`${page.start}:${index}`} type="button" className={`cc-caption-track-cue${selected ? ' selected' : ''}`}
            aria-pressed={selected} disabled={locked || !selection}
            onClick={() => selection && onSelect(selection)}
            style={{ left: startFrame * px, width: durationInFrames * px, top: (HH_ROW_H - TOUCH_TARGET) / 2, bottom: 'auto', height: TOUCH_TARGET }}>
            <span>{text}</span>
          </button>
        );
      })}
    </div>
  );
});
