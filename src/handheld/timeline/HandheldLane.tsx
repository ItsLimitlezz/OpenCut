// One track row: only the clips near the playhead are in the DOM, and a clip re-renders only when
// it, the zoom or the rendered stretch changes.
import { memo, useMemo, type PointerEvent as ReactPointerEvent } from 'react';
import { ClipMediaLayers } from '../../components/timeline/ClipMediaLayers';
import { Icon } from '../../components/icons';
import {
  CLIP_COLOR, fmt, intersectFrameRange, visibleTimelineItems, type Drag, type TimelineFrameWindow, type TimelineIndexes,
} from '../../components/timeline/timelineUtil';
import type { TimelineItem, TrackId } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { theme } from '../../theme';
import { CLIP_TOP, NARROW_PX, TOUCH_TARGET, foldSlivers, inPixels } from './handheldTimelineGeometry';
import { trimEdgeOf, trimmedTiming, type TrimEdge } from './trimSession';

const CLIP_H = TOUCH_TARGET;

type HandlePointerEvent = ReactPointerEvent<HTMLButtonElement>;

export interface EdgeHandleEvents {
  onEnter(itemId: string, edge: TrimEdge): void;
  onPointerDown(event: HandlePointerEvent): void;
  /** Move and release read the clip and edge from the handle's data attributes. */
  onPointerMove(event: HandlePointerEvent): void;
  onPointerUp(event: HandlePointerEvent): void;
  onPointerCancel(event: HandlePointerEvent): void;
}

const HandheldClip = memo(function HandheldClip({ item, startFrame, durationInFrames, srcInFrame, selected, muted, px, remPx, fps, visibleWindow, onSelect }: {
  item: TimelineItem;
  startFrame: number;
  durationInFrames: number;
  srcInFrame: number;
  selected: boolean;
  muted: boolean;
  px: number;
  remPx: number;
  fps: number;
  visibleWindow: TimelineFrameWindow;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  const audible = item.kind === 'audio' || item.kind === 'video';
  const narrow = durationInFrames * px < NARROW_PX;
  return (
    <button
      type="button"
      className={`cc-timeline-clip${selected ? ' is-selected' : ''}${muted && audible ? ' is-audio-muted' : ''}`}
      data-timeline-clip={item.id}
      data-clip-kind={item.kind}
      aria-pressed={selected}
      aria-label={`${item.name} ${fmt(durationInFrames, fps)}${muted && audible ? ` · ${t('轨道已静音')}` : ''}`}
      onClick={() => onSelect(item.id)}
      style={{
        position: 'absolute', left: startFrame * px, width: durationInFrames * px, top: CLIP_TOP, height: CLIP_H,
        display: 'flex', alignItems: 'flex-end', padding: narrow ? 0 : '0 .5rem .25rem', overflow: 'hidden', whiteSpace: 'nowrap',
        borderRadius: '.25rem', color: '#fff', fontSize: '.8125rem', textAlign: 'left', touchAction: 'none', userSelect: 'none',
        background: CLIP_COLOR[item.kind] ?? theme.clipMg,
        backgroundImage: item.kind === 'image' && item.src ? `linear-gradient(90deg, transparent 0%, rgba(0,0,0,.4) 78%), url(${item.src})` : undefined,
        backgroundSize: 'auto 100%', backgroundRepeat: 'no-repeat',
      }}
    >
      {audible && !narrow && (
        <ClipMediaLayers
          item={item} px={px} fps={fps} height={inPixels(CLIP_H, remPx)} clipStartFrame={startFrame} durationInFrames={durationInFrames}
          srcInFrame={srcInFrame} playbackRate={item.playbackRate ?? 1} visibleWindow={visibleWindow}
        />
      )}
      {!narrow && <span className={`cc-clip-label${item.kind === 'audio' ? ' audio' : ''}`}>{item.name}</span>}
    </button>
  );
});

function EdgeHandle({ itemId, edge, left, active, events }: {
  itemId: string;
  edge: TrimEdge;
  left: number;
  active: boolean;
  events: EdgeHandleEvents;
}) {
  const t = useT();
  return (
    <button
      type="button"
      data-item-id={itemId}
      data-edge={edge}
      aria-label={t(edge === 'left' ? '裁剪开头' : '裁剪结尾')}
      aria-pressed={active}
      // Pointer taps are handled on release; only keyboard and controller activation has detail 0.
      onClick={(event) => { if (event.detail === 0) events.onEnter(itemId, edge); }}
      onPointerDown={events.onPointerDown}
      onPointerMove={events.onPointerMove}
      onPointerUp={events.onPointerUp}
      onPointerCancel={events.onPointerCancel}
      style={{
        // Outside the clip, so a short clip keeps two full-size handles and stays tappable itself.
        position: 'absolute', left: edge === 'left' ? `calc(${left}px - ${TOUCH_TARGET})` : left, top: CLIP_TOP, width: TOUCH_TARGET, height: CLIP_H,
        zIndex: 5, display: 'grid', placeItems: 'center', padding: 0, border: 'none', touchAction: 'none',
        borderRadius: edge === 'left' ? '.625rem 0 0 .625rem' : '0 .625rem .625rem 0',
        background: active ? theme.accentDeep : theme.accent, color: theme.onAccent,
      }}
    >
      <Icon name="trim" size={20} />
    </button>
  );
}

export const HandheldLane = memo(function HandheldLane({
  trackId, indexes, fps, px, remPx, visibleWindow, selectedIds, handlesFor, muted, hidden, locked, drag, ripple, onSelect, handleEvents,
}: {
  trackId: TrackId;
  indexes: TimelineIndexes;
  fps: number;
  px: number;
  remPx: number;
  visibleWindow: TimelineFrameWindow;
  selectedIds: readonly string[];
  /** Clip that shows edge handles, when it is on this track. */
  handlesFor: string | null;
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  /** The trim in progress, only when it is on this track. */
  drag: Drag | null;
  ripple: boolean;
  onSelect: (id: string) => void;
  handleEvents: EdgeHandleEvents;
}) {
  // A clip whose handle is under a finger must stay mounted, or its pointer events stop.
  const trimmedId = drag?.id;
  const pinned = useMemo(() => new Set(trimmedId ? [trimmedId] : []), [trimmedId]);
  const { wide: items, runs } = useMemo(() => foldSlivers(visibleTimelineItems(
    indexes.itemWindowsByTrack.get(trackId), visibleWindow, pinned, indexes.itemById, indexes.itemOrderById, trackId,
  ), px, (item) => item.id === handlesFor), [handlesFor, indexes, pinned, px, trackId, visibleWindow]);
  const transitions = (indexes.transitionsByTrack.get(trackId) ?? []).flatMap((transition) => {
    const incoming = indexes.itemById.get(transition.incomingItemId);
    return incoming && intersectFrameRange(incoming.startFrame, 1, visibleWindow) ? [{ id: transition.id, frame: incoming.startFrame }] : [];
  });
  const target = items.find((item) => item.id === handlesFor);
  const targetTiming = target ? trimmedTiming(target, drag) : null;
  const pushed = drag && ripple && drag.mode === 'trim-right' ? drag.deltaF : 0;
  const shiftOf = (item: TimelineItem) => (pushed && drag && item.startFrame >= drag.baseStart + drag.baseDur ? pushed : 0);
  return (
    <div style={{ position: 'absolute', inset: 0, opacity: hidden ? 0.4 : locked ? 0.75 : 1 }}>
      {runs.map(({ first, endFrame }) => (
        <div key={first.id} aria-hidden style={{
          position: 'absolute', left: (first.startFrame + shiftOf(first)) * px, width: (endFrame - first.startFrame) * px,
          top: CLIP_TOP, height: CLIP_H, background: CLIP_COLOR[first.kind] ?? theme.clipMg, pointerEvents: 'none',
        }} />
      ))}
      {items.map((item) => {
        const timing = trimmedTiming(item, drag);
        return (
          <HandheldClip
            key={item.id} item={item} startFrame={timing.startFrame + shiftOf(item)} durationInFrames={timing.durationInFrames}
            srcInFrame={timing.srcInFrame} selected={selectedIds.includes(item.id)} muted={muted}
            px={px} remPx={remPx} fps={fps} visibleWindow={visibleWindow} onSelect={onSelect}
          />
        );
      })}
      {transitions.map((transition) => (
        <span key={transition.id} className="cc-transition-marker" aria-hidden
          style={{ position: 'absolute', top: '50%', left: transition.frame * px, transform: 'translate(-50%, -50%)', zIndex: 3, pointerEvents: 'none' }}>
          <Icon name="swap" size={10} />
        </span>
      ))}
      {target && targetTiming && !locked && (['left', 'right'] as const).map((edge) => {
        const trimming = drag ? trimEdgeOf(drag) : null;
        if (trimming && trimming !== edge) return null;
        const frame = edge === 'left' ? targetTiming.startFrame : targetTiming.startFrame + targetTiming.durationInFrames;
        return <EdgeHandle key={edge} itemId={target.id} edge={edge} left={frame * px} active={trimming === edge} events={handleEvents} />;
      })}
    </div>
  );
});
