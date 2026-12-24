// Zoom, track scroll and the painted position of the handheld timeline. Playback, scrubbing and
// pinching only write CSS transforms; React renders again when the centre has drifted far enough
// to need other clips, or when a zoom settles.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TIME_LIMITS } from '../../components/timeline/useTimelineZoomController';
import { PX_PER_FRAME } from '../../components/timeline/timelineUtil';
import { clampTimelineZoom, fitTimelineZoom, scaleTimelineZoom } from '../../editor/timelineZoom';
import { loadTimelineView, saveTimelineView } from '../../persist/sessionPrefs';
import {
  HH_ROW_H, HH_RULER_H, LIVE_SCALE_MAX, LIVE_SCALE_MIN, RECENTER_PX, centeredFrameWindow, defaultHandheldZoom, inPixels, measureRem,
} from './handheldTimelineGeometry';

const ZOOM_SETTLE_MS = 160;
const FIT_PADDING_PX = 96;

export function useHandheldView({ projectId, timelineId, fps, total, trackCount }: {
  projectId?: string;
  timelineId?: string;
  fps: number;
  total: number;
  trackCount: number;
}) {
  const key = `${projectId ?? ''}\u0000${timelineId ?? ''}`;
  const savedZoom = () => clampTimelineZoom(
    (projectId && timelineId ? loadTimelineView(projectId, timelineId)?.zoom : undefined) ?? defaultHandheldZoom(fps, measureRem()),
    TIME_LIMITS,
  );
  const [view, setView] = useState(() => ({ key, zoom: savedZoom() }));
  // Another timeline tab has its own zoom; adopt it before anything is painted at the old one.
  if (view.key !== key) setView({ key, zoom: savedZoom() });
  const [centerFrame, setCenterFrame] = useState(0);
  const [width, setWidth] = useState(0);
  const [remPx, setRemPx] = useState(measureRem);

  const rootRef = useRef<HTMLElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const tracksRef = useRef<HTMLDivElement | null>(null);
  const headsRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef(0);
  const centerRef = useRef(0);
  const sizeRef = useRef({ width: 0, height: 0, rowH: 0, rulerH: 0 });
  const scrollYRef = useRef(0);
  const zoomRef = useRef(view.zoom);
  const liveZoomRef = useRef(view.zoom);
  const settleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trackCountRef = useRef(trackCount);
  trackCountRef.current = trackCount;

  /** The scale on screen right now, which differs from `px` until a zoom settles. */
  const pixelsPerFrame = useCallback(() => PX_PER_FRAME * liveZoomRef.current, []);

  const paint = useCallback((frame: number) => {
    frameRef.current = frame;
    const pxLive = pixelsPerFrame();
    const x = sizeRef.current.width / 2 - frame * pxLive;
    const scale = liveZoomRef.current / zoomRef.current;
    const y = -scrollYRef.current;
    if (rulerRef.current) rulerRef.current.style.transform = `translate3d(${x}px,0,0) scaleX(${scale})`;
    if (tracksRef.current) tracksRef.current.style.transform = `translate3d(${x}px,${y}px,0) scaleX(${scale})`;
    if (headsRef.current) headsRef.current.style.transform = `translate3d(0,${y}px,0)`;
    if (Math.abs(frame - centerRef.current) * pxLive > RECENTER_PX) {
      centerRef.current = frame;
      setCenterFrame(frame);
    }
  }, [pixelsPerFrame]);

  const commitZoom = useCallback(() => {
    if (settleRef.current) clearTimeout(settleRef.current);
    settleRef.current = null;
    centerRef.current = frameRef.current;
    setCenterFrame(frameRef.current);
    setView((current) => ({ ...current, zoom: liveZoomRef.current }));
  }, []);

  const zoomBy = useCallback((factor: number) => {
    if (!(factor > 0)) return;
    liveZoomRef.current = scaleTimelineZoom(liveZoomRef.current, factor, TIME_LIMITS);
    paint(frameRef.current);
    const scale = liveZoomRef.current / zoomRef.current;
    if (scale < LIVE_SCALE_MIN || scale > LIVE_SCALE_MAX) { commitZoom(); return; }
    if (settleRef.current) clearTimeout(settleRef.current);
    settleRef.current = setTimeout(commitZoom, ZOOM_SETTLE_MS);
  }, [commitZoom, paint]);

  const fitToView = useCallback(() => {
    const zoom = fitTimelineZoom(sizeRef.current.width, 0, FIT_PADDING_PX, total, PX_PER_FRAME, TIME_LIMITS);
    if (zoom === null) return;
    liveZoomRef.current = zoom;
    commitZoom();
  }, [commitZoom, total]);

  const scrollTo = useCallback((y: number) => {
    const max = Math.max(0, trackCountRef.current * sizeRef.current.rowH - (sizeRef.current.height - sizeRef.current.rulerH));
    scrollYRef.current = Math.max(0, Math.min(max, y));
    paint(frameRef.current);
  }, [paint]);
  const scrollTracks = useCallback((dy: number) => scrollTo(scrollYRef.current + dy), [scrollTo]);
  const revealTrack = useCallback((index: number) => {
    const { height, rowH, rulerH } = sizeRef.current;
    const top = index * rowH;
    const visible = height - rulerH;
    if (top < scrollYRef.current) scrollTo(top);
    else if (top + rowH > scrollYRef.current + visible) scrollTo(top + rowH - visible);
  }, [scrollTo]);

  const frameAtClientX = useCallback((clientX: number) => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return frameRef.current;
    const fromCenter = clientX - rect.left - rect.width / 2;
    return Math.round(frameRef.current + fromCenter / pixelsPerFrame());
  }, [pixelsPerFrame]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const measure = () => {
      const rem = measureRem();
      sizeRef.current = {
        width: root.clientWidth, height: root.clientHeight, rowH: inPixels(HH_ROW_H, rem), rulerH: inPixels(HH_RULER_H, rem),
      };
      setWidth(root.clientWidth);
      setRemPx(rem);
      scrollTracks(0);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [scrollTracks]);

  // The clips were just laid out at the new zoom, so the scale on top of them has to go in the same frame.
  const paintedKeyRef = useRef(view.key);
  useLayoutEffect(() => {
    zoomRef.current = view.zoom;
    if (paintedKeyRef.current !== view.key) {
      paintedKeyRef.current = view.key;
      liveZoomRef.current = view.zoom;
      scrollYRef.current = 0;
    }
    paint(frameRef.current);
  }, [paint, view]);
  useLayoutEffect(() => { scrollTracks(0); }, [scrollTracks, trackCount]);

  useEffect(() => {
    if (projectId && timelineId && view.key === key) saveTimelineView(projectId, timelineId, { zoom: view.zoom });
  }, [key, projectId, timelineId, view]);
  useEffect(() => () => { if (settleRef.current) clearTimeout(settleRef.current); }, []);

  const px = PX_PER_FRAME * view.zoom;
  const visibleWindow = useMemo(() => centeredFrameWindow(centerFrame, width, px), [centerFrame, px, width]);
  return {
    rootRef, rulerRef, tracksRef, headsRef, px, remPx, pixelsPerFrame, visibleWindow,
    paint, zoomBy, fitToView, scrollTracks, revealTrack, frameAtClientX,
  };
}
