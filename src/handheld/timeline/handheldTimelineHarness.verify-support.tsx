// Page for handheldTimeline.browser.verify.ts: the real timeline and store around a stand-in player.
import { Profiler, StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PlayerRef } from '@remotion/player';
import type { CaptionSelectionRef } from '../../captions/captionSelection';
import type { Drag } from '../../components/timeline/timelineUtil';
import { useEditor } from '../../editor/store';
import type { ProjectDoc, TimelineItem, TimelineState } from '../../editor/types';
import { initSkins } from '../../skins';
import type { TimelineShortcutApi } from '../../shortcuts/timelineApi';
import { HandheldTimeline, type HandheldTimelineControl } from './HandheldTimeline';
import '../../index.css';

const FPS = 30;
const CLIP = 90;
const CLIPS = 2000;

function createPlayer(lastFrame: number) {
  const events = new EventTarget();
  let frame = 0;
  let playing = false;
  let started = 0;
  const emit = (type: string) => events.dispatchEvent(new CustomEvent(type, { detail: { frame } }));
  const tick = (now: number) => {
    if (!playing) return;
    started ||= now - (frame * 1000) / FPS;
    const next = Math.min(lastFrame, Math.floor(((now - started) * FPS) / 1000));
    if (next !== frame) { frame = next; emit('frameupdate'); }
    requestAnimationFrame(tick);
  };
  const play = () => { if (playing) return; playing = true; started = 0; emit('play'); requestAnimationFrame(tick); };
  const pause = () => { if (!playing) return; playing = false; emit('pause'); };
  return {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    getContainerNode: () => null,
    getCurrentFrame: () => frame,
    isPlaying: () => playing,
    seekTo: (next: number) => { frame = next; started = 0; emit('frameupdate'); },
    play, pause, toggle: () => (playing ? pause() : play()),
  } as unknown as PlayerRef;
}

const clip = (index: number, track: string, kind: TimelineItem['kind'], startFrame = index * CLIP): TimelineItem => ({
  id: `${track}-${index}`, name: `Clip ${track} ${index}`, kind, track, startFrame, durationInFrames: CLIP, srcInFrame: 100,
  ...(kind === 'video' || kind === 'audio' ? { src: '/clip.mp4' } : {}),
});
const doc = {
  version: 3, mediaFolders: [], activeTimelineId: 'main',
  assets: [{ id: 'asset', name: 'clip', kind: 'video', src: '/clip.mp4', durationInFrames: 10_000 }],
  timelines: [{
    id: 'main', name: 'Main', order: 0, fps: FPS, width: 1920, height: 1080, selectedId: null, selectedIds: [],
    trackOrder: ['C1', 'V3', 'V2', 'V1', 'A1', 'A2'],
    tracks: {
      C1: { kind: 'caption', captions: {
        enabled: true, preset: 'classic', sourceEntries: [{ id: 'lane', itemId: 'manual:lane', kind: 'manual', words: [{ id: 'cue', text: 'Hello there', start: 0, end: 3000 }] }],
      } },
      V3: { kind: 'video' }, V2: { kind: 'video' }, V1: { kind: 'video' }, A1: { kind: 'audio' }, A2: { kind: 'audio', muted: true },
    },
    items: [
      ...Array.from({ length: CLIPS }, (_, index) => clip(index, 'V1', 'video')),
      // Every second slot, so its clips have room to grow.
      ...Array.from({ length: CLIPS / 2 }, (_, index) => clip(index, 'V2', 'text', index * CLIP * 2)),
      clip(0, 'A1', 'audio'), clip(0, 'A2', 'audio'),
    ],
    markers: [
      { id: 'marker', scope: 'project', fromFrame: 60, durationFrames: 0, note: 'Beat', color: 'blue' },
      { id: 'later', scope: 'project', fromFrame: 12_000, durationFrames: 0, note: 'Later', color: 'blue' },
    ],
  }],
} as unknown as ProjectDoc;

export interface HarnessWindow {
  control: HandheldTimelineControl | null;
  shortcuts: TimelineShortcutApi | null;
  player: PlayerRef;
  state: TimelineState;
  undo: () => void;
  remove: (id: string) => void;
  trims: Array<Drag | null>;
  captions: CaptionSelectionRef[];
  commits: number;
  rerender: () => void;
}

const player = createPlayer(CLIP * CLIPS - 1);
const harness: HarnessWindow = { player, trims: [], commits: 0, control: null, shortcuts: null } as unknown as HarnessWindow;
(window as unknown as { harness: HarnessWindow }).harness = harness;
const empty = location.search === '?empty';
if (empty) {
  doc.timelines[0]!.items = [];
  doc.timelines[0]!.markers = [];
  doc.timelines[0]!.tracks = { V1: { kind: 'video' }, A1: { kind: 'audio' } };
  doc.timelines[0]!.trackOrder = ['V1', 'A1'];
}

function Harness() {
  const editor = useEditor(doc);
  const playerRef = useRef<PlayerRef | null>(empty ? null : player);
  const [captions, setCaptions] = useState<CaptionSelectionRef[]>([]);
  const [, setTick] = useState(0);
  harness.state = editor.state;
  harness.undo = editor.commands.undo;
  harness.remove = editor.commands.removeItem;
  harness.captions = captions;
  harness.rerender = () => setTick((tick) => tick + 1);
  return (
    <Profiler id="timeline" onRender={() => { harness.commits += 1; }}>
      <div style={{ position: 'fixed', inset: 'auto 0 0', height: 220, display: 'flex', flexDirection: 'column' }}>
        <HandheldTimeline
          state={editor.state} commands={editor.commands} playerRef={playerRef} projectId="harness"
          shortcutApiRef={{ get current() { return harness.shortcuts; }, set current(api) { harness.shortcuts = api; } }}
          selectedCaptions={captions} onSelectCaption={(selection) => setCaptions(selection ? [selection] : [])}
          onTrimChange={(drag) => harness.trims.push(drag)}
          controlRef={(control) => { harness.control = control; }}
        />
      </div>
    </Profiler>
  );
}

initSkins();
createRoot(document.getElementById('root')!).render(<StrictMode><Harness /></StrictMode>);
