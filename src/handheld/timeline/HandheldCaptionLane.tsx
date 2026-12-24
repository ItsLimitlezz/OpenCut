import { memo, useMemo } from 'react';
import { captionPageSelection } from '../../captions/captionPageSelection';
import { captionSelectionKey, type CaptionSelectionRef } from '../../captions/captionSelection';
import { captionPages } from '../../captions/exportCaptions';
import type { CaptionsData } from '../../captions/types';
import { manualCueTargets } from '../../captions/useCaptionCueGestures';
import { intersectFrameRange, type TimelineFrameWindow } from '../../components/timeline/timelineUtil';
import type { TimelineItem, TrackId } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { CLIP_TOP, NARROW_PX, TOUCH_TARGET, foldSlivers } from './handheldTimelineGeometry';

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
  const cues = useMemo(() => (captions ? captionPages(captions, items, fps) : []).map((page, index) => ({
    page, index,
    startFrame: Math.max(0, Math.round(page.start * fps / 1000)),
    durationInFrames: Math.max(2, Math.round((page.end - page.start) * fps / 1000)),
  })), [captions, fps, items]);
  const targets = useMemo(() => manualCueTargets(captions), [captions]);
  const selectedKeys = selectedCaptions.map(captionSelectionKey);
  if (!cues.length) return <span className="cc-caption-track-empty" style={{ left: '3.75rem', fontSize: '.875rem', whiteSpace: 'nowrap' }}>{t('字幕轨道为空')}</span>;
  const { wide, runs } = foldSlivers(
    cues.filter((cue) => intersectFrameRange(cue.startFrame, cue.durationInFrames, visibleWindow)), px,
  );
  const box = { top: CLIP_TOP, bottom: 'auto', height: TOUCH_TARGET };
  return (
    <div style={{ position: 'absolute', inset: 0, opacity: !captions?.enabled ? 0.4 : locked ? 0.75 : 1 }}>
      {runs.map(({ first, endFrame }) => (
        <div key={first.index} aria-hidden className="cc-caption-track-cue"
          style={{ ...box, left: first.startFrame * px, width: (endFrame - first.startFrame) * px, padding: 0, pointerEvents: 'none' }} />
      ))}
      {wide.map(({ page, index, startFrame, durationInFrames }) => {
        const narrow = durationInFrames * px < NARROW_PX;
        const selection = captionPageSelection(page, trackId, captions, items, fps, targets);
        const selected = !!selection && selectedKeys.includes(captionSelectionKey(selection));
        const text = page.words.map((word) => word.text.trim()).filter(Boolean).join(' ');
        return (
          <button key={`${page.start}:${index}`} type="button" className={`cc-caption-track-cue${selected ? ' selected' : ''}`}
            aria-label={text} aria-pressed={selected} disabled={locked || !selection}
            onClick={() => selection && onSelect(selection)}
            style={{ ...box, left: startFrame * px, width: durationInFrames * px, padding: narrow ? 0 : undefined }}>
            {!narrow && <span>{text}</span>}
          </button>
        );
      })}
    </div>
  );
});
