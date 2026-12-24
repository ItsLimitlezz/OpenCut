// Timeline for the handheld layout: the playhead stays in the middle and the content slides under
// it, so one finger anywhere scrubs and the controller always acts on what is at the centre.
import {
  useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent, type Ref,
} from 'react';
import type { FxClip } from '../../components/timeline/ClipContextMenu';
import { Icon } from '../../components/icons';
import { MarkerEditor } from '../../components/timeline/MarkerEditor';
import { timelineFitTotalFrames } from '../../components/timeline/timelineFitRange';
import { seekTimelineFromPointer } from '../../components/timeline/timelineSeek';
import type { TimelineProps } from '../../components/timeline/timelineTypes';
import { buildTimelineIndexes, fmt, type Drag, type EditMode } from '../../components/timeline/timelineUtil';
import { useCaptionClipboard } from '../../components/timeline/useCaptionClipboard';
import { audibleAudioItemAt, usePlayheadPaint } from '../../components/timeline/usePlayheadPaint';
import { useTimelineShortcuts } from '../../components/timeline/useTimelineShortcuts';
import type { CaptionSelectionRef } from '../../captions/captionSelection';
import { captionsOnTrack, selectedIdsOf, timelineTrackIds, trackAlias, trackKind } from '../../editor/types';
import { useSessionState } from '../../hosted/useHostedProjectSession';
import { usePersistedState } from '../../hooks/usePersistedState';
import { useT } from '../../i18n/locale';
import { theme, themeAlpha } from '../../theme';
import { releaseFocus } from '../focus/focusables';
import { HandheldCaptionLane } from './HandheldCaptionLane';
import { HandheldLane } from './HandheldLane';
import { HandheldRuler } from './HandheldRuler';
import { TrimBar } from './TrimBar';
import { HH_HEAD_W, HH_ROW_H, HH_RULER_H } from './handheldTimelineGeometry';
import { createPlayheadMotion } from './playheadMotion';
import { createTimelineGestures } from './touchGestures';
import { splitTargetAt, trimTargetAt, trimEdgeOf, type TrimEdge } from './trimSession';
import { useEdgeHandles } from './useEdgeHandles';
import { useHandheldView } from './useHandheldView';
import { useTrimSession } from './useTrimSession';

/** Full trigger or stick deflection plays at this many times normal speed, */
const SHUTTLE_MAX_RATE = 8;
/** or crosses this much of the screen per second where that is faster: a long project zoomed out took minutes. */
const SHUTTLE_SCREENS_PER_SECOND = 0.25;
/** A release slower than this is a placement, not a flick. */
const FLICK_MIN_PX_PER_SECOND = 300;
const NO_CAPTIONS: CaptionSelectionRef[] = [];

export interface HandheldTimelineControl {
  /** Cut the clip at the playhead; without a selection, the topmost clip there. */
  split(): void;
  /** Start trimming the selected clip, or the one under the playhead. */
  beginTrim(edge: TrimEdge): void;
  nudge(frames: number): void;
  commit(): void;
  cancel(): void;
  zoomBy(factor: number): void;
  /** Move the playhead while held: -1..1, eased so a light press moves slowly; 0 stops. */
  shuttle(value: number): void;
  /** Scroll the tracks by pixels, for the right stick. */
  scrollTracks(dy: number): void;
}

export interface HandheldTimelineProps extends TimelineProps {
  /** The trim in progress, for a magnified preview; null when it ends. */
  onTrimChange(drag: Drag | null): void;
  controlRef: Ref<HandheldTimelineControl>;
}

export function HandheldTimeline({
  state, commands, playerRef, projectId, shortcutApiRef, selectedCaptions = NO_CAPTIONS, onSelectCaption,
  onTrimChange, controlRef,
}: HandheldTimelineProps) {
  const t = useT();
  const { canEdit } = useSessionState();
  const timelineId = (state as { id?: string }).id;
  const { items, transitions } = state;
  const total = useMemo(() => timelineFitTotalFrames(state), [state]);
  const indexes = useMemo(() => buildTimelineIndexes({ items, transitions }), [items, transitions]);
  const trackIds = timelineTrackIds(state);
  const selectedIds = selectedIdsOf(state);
  const stateRef = useRef(state);
  stateRef.current = state;

  const view = useHandheldView({ projectId, timelineId, fps: state.fps, total, trackCount: trackIds.length });
  const { px, remPx, visibleWindow, pixelsPerFrame, zoomBy, scrollTracks, rootRef } = view;
  const getAudibleItem = useCallback((frame: number) => audibleAudioItemAt(stateRef.current, frame), []);
  const { playheadRef, toolbarTimecodeRef, paintPlayhead, playing } = usePlayheadPaint({
    playerRef, projectId, timelineId, fps: state.fps, total, px, getAudibleItem, onPaint: view.paint,
  });
  const seekFrame = (frame: number) => {
    const clamped = Math.max(0, Math.min(Math.round(frame), total - 1));
    playerRef.current?.seekTo(clamped);
    // Forced: the throttled timecode would otherwise stop on a frame before the one shown.
    paintPlayhead(clamped, true);
  };

  const [editMode, setEditMode] = usePersistedState<EditMode>('cc.editMode', 'selection');
  const [snapping, setSnapping] = usePersistedState('cc.snapping', true);
  const [fxClip, setFxClip] = useState<FxClip | null>(null);
  const [editMarker, setEditMarker] = useState<string | null>(null);
  const editing = editMarker ? state.markers?.find((marker) => marker.id === editMarker) : undefined;
  const ripple = editMode === 'trim';
  const trim = useTrimSession({ state, commands, ripple, snapping, onTrimChange });
  const { drag } = trim;

  const split = () => {
    if (trim.dragRef.current) return;
    const target = splitTargetAt(state, playheadRef.current, state.selectedId);
    if (target) commands.splitItem(target, playheadRef.current);
  };
  const { copyCaptionSelections, pasteCaptionClipboard } = useCaptionClipboard({
    state, commands, selectedCaptions, playheadRef, t,
  });
  const { zoneIn, zoneOut } = useTimelineShortcuts({
    shortcutApiRef, state, commands, playerRef, playheadRef, total,
    seekFrame, paintPlayhead, setEditMode, setSnapping, fitToView: view.fitToView, zoomBy: view.zoomBy,
    bladeSelected: split, setEditMarker, fxClip, setFxClip,
    copySelectedCaptions: copyCaptionSelections, pasteCaptionClipboard,
  });

  // Input handlers outlive renders (a finger or trigger can be held across many), so they read the
  // newest closures through one ref.
  const live = { seekFrame, total, scrubTo: (frame: number) => {
    seekTimelineFromPointer(playerRef.current, Math.max(0, Math.min(Math.round(frame), total - 1)), (at) => paintPlayhead(at, true));
  } };
  const liveRef = useRef(live);
  liveRef.current = live;
  const motion = useMemo(() => createPlayheadMotion({
    getFrame: () => playheadRef.current,
    getLastFrame: () => liveRef.current.total - 1,
    seek: (frame) => liveRef.current.seekFrame(frame),
  }), [playheadRef]);
  useEffect(() => () => motion.stop(), [motion]);
  // Playback owns the playhead once it starts; a flick must not keep pulling it.
  useEffect(() => { if (playing) motion.stop(); }, [motion, playing]);

  const enterTrim = (itemId: string, edge: TrimEdge) => {
    const open = trim.dragRef.current;
    const item = indexes.itemById.get(itemId);
    if (!canEdit || !item || state.tracks?.[item.track]?.locked) return;
    if (open && open.id === itemId && trimEdgeOf(open) === edge) return;
    motion.stop();
    playerRef.current?.pause();
    if (state.selectedId !== itemId) commands.selectItem(itemId);
    trim.begin(itemId, edge);
    view.revealTrack(trackIds.indexOf(item.track));
    seekFrame(edge === 'left' ? item.startFrame : item.startFrame + item.durationInFrames - 1);
  };
  useImperativeHandle(controlRef, () => ({
    split,
    beginTrim: (edge) => {
      const target = trimTargetAt(state, playheadRef.current, state.selectedId);
      if (target) enterTrim(target, edge);
    },
    nudge: trim.nudge,
    commit: trim.commit,
    cancel: trim.cancel,
    zoomBy: view.zoomBy,
    shuttle: (value) => {
      if (value) playerRef.current?.pause();
      const screen = (rootRef.current?.clientWidth ?? 0) / pixelsPerFrame();
      motion.run(Math.sign(value) * Math.min(1, value * value) * Math.max(SHUTTLE_MAX_RATE * state.fps, screen * SHUTTLE_SCREENS_PER_SECOND));
    },
    scrollTracks: view.scrollTracks,
  }));

  const handleEvents = useEdgeHandles({
    enter: enterTrim,
    dragStart: (itemId, edge) => {
      motion.stop();
      playerRef.current?.pause();
      trim.beginFinger(itemId, edge);
    },
    dragBy: (dx) => trim.moveFinger(dx / pixelsPerFrame(), playheadRef.current, pixelsPerFrame()),
    dragEnd: trim.endFinger,
    dragCancel: trim.cancelFinger,
  });

  const gestures = useMemo(() => {
    let startFrame = 0;
    return createTimelineGestures({
      capture: (id) => rootRef.current?.setPointerCapture(id),
      onScrubStart: () => { startFrame = playheadRef.current; },
      onScrub: (dx) => liveRef.current.scrubTo(startFrame - dx / pixelsPerFrame()),
      onScrubEnd: (velocity) => {
        if (Math.abs(velocity) > FLICK_MIN_PX_PER_SECOND) motion.run(-velocity / pixelsPerFrame(), true);
      },
      onPinch: zoomBy,
      onTrackPan: (dy) => scrollTracks(-dy),
    });
  }, [motion, pixelsPerFrame, playheadRef, rootRef, scrollTracks, zoomBy]);
  // A tap that catches a glide only stops it; it does not also select what happens to pass by.
  const caughtGlideRef = useRef(false);
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    caughtGlideRef.current = motion.moving;
    motion.stop();
    // A mouse press can be released outside before it is captured; a first contact starts afresh.
    if (event.isPrimary) gestures.cancel();
    gestures.down(event.pointerId, event.clientX, event.clientY, event.timeStamp);
  };

  const selectClip = useCallback((id: string) => {
    // A tap beside the handle must not throw away the trim in progress.
    if (trim.dragRef.current) return;
    onSelectCaption?.(null);
    commands.selectItem(id);
  }, [commands, onSelectCaption, trim.dragRef]);
  const selectCaption = useCallback((selection: CaptionSelectionRef) => {
    if (!trim.dragRef.current) onSelectCaption?.(selection);
  }, [onSelectCaption, trim.dragRef]);

  // D-pad focus can land on a clip, caption or marker rendered beyond the screen edge; bring it to
  // the playhead. Focus coming back from a closed dialog has no previous element here and must not seek.
  const onFocus = (event: React.FocusEvent<HTMLElement>) => {
    const { currentTarget: root, target } = event;
    if (!root.contains(event.relatedTarget)) return;
    const track = target.closest<HTMLElement>('[data-handheld-track]');
    if (track) view.revealTrack(trackIds.indexOf(track.dataset.handheldTrack!));
    const { left, right } = root.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    if (box.right < left) seekFrame(view.frameAtClientX(box.right) - 1);
    else if (box.left > right) seekFrame(view.frameAtClientX(box.left));
  };
  // Focus left behind on a clip that has moved off screen would send the next D-pad press back to
  // it, so let go of it whenever the rendered stretch moves on.
  useLayoutEffect(() => {
    const root = rootRef.current?.getBoundingClientRect();
    const active = document.activeElement;
    if (!root || !(active instanceof HTMLElement) || !view.tracksRef.current?.contains(active)) return;
    const { left, right } = active.getBoundingClientRect();
    if (right < root.left || left > root.right) releaseFocus(active);
  }, [rootRef, view.tracksRef, visibleWindow]);

  const handlesFor = drag?.id ?? (canEdit ? state.selectedId : null);
  const handlesTrack = handlesFor ? indexes.itemById.get(handlesFor)?.track : undefined;
  const rows = `calc(${trackIds.length} * ${HH_ROW_H})`;
  return (
    <>
    <section
      ref={rootRef}
      className="hh-timeline"
      data-cc-shortcut-surface="timeline"
      tabIndex={-1}
      onFocus={onFocus}
      onPointerDown={onPointerDown}
      onPointerMove={(event) => gestures.move(event.pointerId, event.clientX, event.clientY, event.timeStamp)}
      onPointerUp={(event) => gestures.up(event.pointerId, event.timeStamp)}
      onPointerCancel={gestures.cancel}
      // A finger that rests before it scrubs is a long press, which opens the browser's menu.
      onContextMenu={(event) => event.preventDefault()}
      onClickCapture={(event) => { if (caughtGlideRef.current && event.detail > 0) event.stopPropagation(); }}
      style={{
        // `clip`, not `hidden`: focusing a clip must not scroll the content out from under the playhead.
        position: 'relative', flex: 1, minHeight: 0, height: '100%', overflow: 'clip', outline: 'none',
        background: theme.bg, touchAction: 'none', userSelect: 'none',
      }}
    >
      <div data-handheld-ruler style={{ position: 'absolute', inset: '0 0 auto', height: HH_RULER_H, borderBottom: `0.5px solid ${theme.border}` }}
        onClick={(event) => { if (event.target === event.currentTarget) live.scrubTo(view.frameAtClientX(event.clientX)); }}>
        <div ref={view.rulerRef} style={{ position: 'absolute', left: 0, top: 0, bottom: 0, transformOrigin: '0 0', willChange: 'transform' }}>
          <HandheldRuler fps={state.fps} total={total} px={px} visibleWindow={visibleWindow} markers={state.markers ?? []}
            zoneIn={zoneIn} zoneOut={zoneOut} onEditMarker={setEditMarker} />
        </div>
      </div>
      <div style={{ position: 'absolute', inset: `${HH_RULER_H} 0 0`, overflow: 'clip' }}
        onClick={(event) => {
          if (event.target !== event.currentTarget || trim.dragRef.current) return;
          onSelectCaption?.(null);
          commands.selectItem(null);
        }}>
        <div ref={view.tracksRef} style={{ position: 'absolute', left: 0, top: 0, width: 0, height: rows, transformOrigin: '0 0', willChange: 'transform' }}>
          {trackIds.map((trackId, index) => {
            const config = state.tracks?.[trackId];
            const lane = { trackId, px, visibleWindow, fps: state.fps, locked: config?.locked ?? false };
            return (
              <div key={trackId} data-handheld-track={trackId} style={{ position: 'absolute', top: `calc(${index} * ${HH_ROW_H})`, height: HH_ROW_H }}>
                {trackKind(state, trackId) === 'caption' ? (
                  <HandheldCaptionLane {...lane} captions={captionsOnTrack(state, trackId)} items={items}
                    selectedCaptions={selectedCaptions} onSelect={selectCaption} />
                ) : (
                  <HandheldLane {...lane} remPx={remPx} indexes={indexes} selectedIds={selectedIds}
                    handlesFor={handlesTrack === trackId ? handlesFor : null}
                    muted={config?.muted ?? false} hidden={config?.hidden ?? false}
                    drag={drag?.baseTrack === trackId ? drag : null} ripple={ripple}
                    onSelect={selectClip} handleEvents={handleEvents} />
                )}
              </div>
            );
          })}
          {drag && drag.snapAt !== null && (
            <div className="cc-snap-guide" style={{ position: 'absolute', top: 0, left: drag.snapAt * px, height: rows }} />
          )}
        </div>
        <div ref={view.headsRef} style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
          {trackIds.map((trackId) => {
            const config = state.tracks?.[trackId];
            return (
              <div key={trackId} style={{ height: HH_ROW_H, boxSizing: 'border-box', borderBottom: `0.5px solid ${theme.border}` }}>
                <div style={{ width: HH_HEAD_W, height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 2, background: `color-mix(in srgb, ${theme.panel} 78%, transparent)`, color: theme.textMuted, fontSize: '.8125rem', fontWeight: 600 }}>
                  {trackAlias(state, trackId)}
                  <span style={{ display: 'flex', gap: 2 }}>
                    {config?.muted && <Icon name="volumeOff" size={12} />}
                    {config?.hidden && <Icon name="eyeOff" size={12} />}
                    {config?.locked && <Icon name="lock" size={12} />}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <span ref={toolbarTimecodeRef} style={{ position: 'absolute', left: '.5rem', top: '.25rem', padding: '.125rem .375rem', borderRadius: '.25rem', fontSize: '.875rem', fontVariantNumeric: 'tabular-nums', color: theme.textStrong, background: theme.panel, pointerEvents: 'none' }}>
        {`${fmt(0, state.fps)} / ${fmt(total, state.fps)}`}
      </span>
      <div data-handheld-playhead className="cc-playhead" style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: 2, marginLeft: -1, pointerEvents: 'none', zIndex: 6 }} />
      {drag && <TrimBar drag={drag} ripple={ripple} onNudge={trim.nudge} onCommit={trim.commit} onCancel={trim.cancel}
        onRippleChange={(on) => setEditMode(on ? 'trim' : 'selection')} />}
    </section>
    {/* Beside the timeline, not inside: touches and shortcuts in the dialog must not reach it. */}
    {editing && (
      <div role="dialog" aria-modal="true" aria-label={t('标记')}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); setEditMarker(null); } }}
        style={{ position: 'fixed', inset: 0, zIndex: 40, display: 'grid', placeItems: 'center', background: themeAlpha.shadow(0.5) }}>
        <MarkerEditor touch editing={editing} fps={state.fps} commands={commands} onClose={() => setEditMarker(null)} />
      </div>
    )}
    </>
  );
}
