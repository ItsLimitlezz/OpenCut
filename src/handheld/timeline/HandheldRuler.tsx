import { memo } from 'react';
import {
  fmtRuler, framePointInWindow, intersectFrameRange, rulerMajorSeconds, rulerMinorCount, rulerTickWindow,
  type TimelineFrameWindow,
} from '../../components/timeline/timelineUtil';
import { MARKER_HEX, type Marker } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { theme, themeAlpha } from '../../theme';
import { TOUCH_TARGET } from './handheldTimelineGeometry';

export const HandheldRuler = memo(function HandheldRuler({
  fps, total, px, visibleWindow, markers, zoneIn, zoneOut, onEditMarker,
}: {
  fps: number;
  total: number;
  px: number;
  visibleWindow: TimelineFrameWindow;
  markers: readonly Marker[];
  zoneIn: number | null;
  zoneOut: number | null;
  onEditMarker: (id: string) => void;
}) {
  const t = useT();
  const majorSeconds = rulerMajorSeconds(px, fps);
  const majorFrames = Math.max(1, Math.round(majorSeconds * fps));
  const minorTicks = rulerMinorCount(majorSeconds);
  const ticks = rulerTickWindow(visibleWindow, total, majorFrames, minorTicks);
  const zone = zoneIn !== null && zoneOut !== null && zoneOut > zoneIn
    ? intersectFrameRange(zoneIn, zoneOut - zoneIn, visibleWindow)
    : null;
  return (
    <>
      {Array.from({ length: ticks.majorCount }, (_, offset) => {
        const frame = (ticks.firstMajor + offset * ticks.majorStride) * majorFrames;
        return (
          <div key={frame} style={{ position: 'absolute', left: frame * px, bottom: 0, height: '.75rem', borderLeft: `1px solid ${theme.borderLight}`, pointerEvents: 'none' }}>
            <span style={{ position: 'absolute', left: '.25rem', bottom: '.5rem', fontSize: '.8125rem', whiteSpace: 'nowrap', color: theme.textMuted, fontVariantNumeric: 'tabular-nums' }}>
              {fmtRuler(frame, fps)}
            </span>
          </div>
        );
      })}
      {zone && (
        <div title={t('入出点区间')} style={{
          position: 'absolute', left: zone.startFrame * px, width: (zone.endFrame - zone.startFrame) * px, top: 0, bottom: 0,
          background: themeAlpha.accent(0.2), pointerEvents: 'none',
        }} />
      )}
      {[zoneIn, zoneOut].map((frame, index) => frame !== null && framePointInWindow(frame, visibleWindow) && (
        <div key={index === 0 ? 'in' : 'out'} style={{ position: 'absolute', left: frame * px, top: 0, bottom: 0, width: 2, background: theme.accent, pointerEvents: 'none' }} />
      ))}
      {markers.map((marker) => {
        if (marker.scope !== 'project' || !intersectFrameRange(marker.fromFrame, Math.max(1, marker.durationFrames), visibleWindow)) return null;
        return (
          <button key={marker.id} type="button" onClick={() => onEditMarker(marker.id)}
            aria-label={marker.note ? `${t('标记')}: ${marker.note}` : t('标记')}
            style={{ position: 'absolute', left: `calc(${marker.fromFrame * px}px - ${TOUCH_TARGET} / 2)`, top: 0, width: TOUCH_TARGET, height: TOUCH_TARGET, padding: '2px 0 0', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', background: 'none', border: 'none' }}>
            <svg style={{ width: '1.125rem', height: '1.25rem' }} viewBox="0 0 24 24" fill={MARKER_HEX[marker.color]} aria-hidden>
              <path d="M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            </svg>
            {marker.durationFrames > 0 && (
              <span style={{ position: 'absolute', left: '50%', bottom: 0, width: marker.durationFrames * px, height: 4, borderRadius: 2, background: MARKER_HEX[marker.color] }} />
            )}
          </button>
        );
      })}
    </>
  );
});
