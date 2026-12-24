import { memo, useMemo, useState } from 'react';
import { HistoryGestureProvider } from '../../components/inspector/InspectorKeyframeControls';
import { useHistoryGesture } from '../../components/inspector/historyGesture';
import { Icon, type IconName } from '../../components/icons';
import { clipPeakVolume } from '../../editor/keyframes';
import type { EditorCommands } from '../../editor/store';
import { timelineTrackIds, trackAlias, trackKind, type TimelineItem, type TimelineState, type TrackId } from '../../editor/types';
import { useT } from '../../i18n/locale';
import { SheetFrame } from './SheetFrame';

const DUCK_ROLES = [[null, '不闪避'], ['anchor', '主轨 · 说话'], ['follower', '跟随 · 背景音乐']] as const;
const DUCK_DEPTHS = [-6, -12, -18, -24] as const;
const DEFAULT_DUCK_DEPTH = -12;

interface MixerProps { state: TimelineState; commands: EditorCommands }

/** Memoized: a track can have hundreds, and dragging one slider changes the timeline on every step. */
const VolumeRow = memo(function VolumeRow({ item, locked, commands }: { item: TimelineItem; locked: boolean; commands: EditorCommands }) {
  const gesture = useHistoryGesture();
  // With a volume curve the slider moves the whole curve, as in the inspector.
  const volume = clipPeakVolume(item);
  return (
    <label className="hh-volume">
      <span>{item.name}</span>
      <input type="range" min={0} max={2} step={0.05} value={volume} disabled={locked} aria-label={item.name} {...gesture}
        onChange={(event) => commands.setItemVolume(item.id, Number(event.target.value))} />
      <output>{Math.round(volume * 100)}%</output>
    </label>
  );
});

function MixerTrack({ trackId, clips, state, commands }: MixerProps & { trackId: TrackId; clips: readonly TimelineItem[] }) {
  const t = useT();
  const track = state.tracks?.[trackId];
  // Opening every clip of a long edit at once would bury the tracks below.
  const [expanded, setExpanded] = useState(clips.length <= 3);
  const flag = (icon: IconName, label: string, on: boolean, name: 'muted' | 'hidden' | 'locked') => (
    <button type="button" className="hh-icon-button" aria-label={t(label)} aria-pressed={on} onClick={() => commands.toggleTrackFlag(trackId, name)}>
      <Icon name={icon} size={20} />
    </button>
  );
  const muted = track?.muted ?? false;
  const hidden = track?.hidden ?? false;
  const locked = track?.locked ?? false;
  const isVideo = trackKind(state, trackId) === 'video';
  return (
    <article className="hh-track" data-muted={muted || undefined}>
      <header>
        <b data-kind={isVideo ? 'video' : 'audio'}>{trackAlias(state, trackId)}</b>
        <h3>{track?.name}</h3>
        {flag(muted ? 'volumeOff' : 'volume', muted ? '取消静音' : '静音轨道', muted, 'muted')}
        {isVideo && flag(hidden ? 'eyeOff' : 'eye', hidden ? '显示轨道' : '隐藏轨道', hidden, 'hidden')}
        {flag(locked ? 'lock' : 'unlock', locked ? '解锁轨道' : '锁定轨道', locked, 'locked')}
      </header>
      <div className="hh-field">
        <span>{t('自动闪避')}</span>
        <div className="hh-segments">
          {DUCK_ROLES.map(([role, label]) => (
            <button key={label} type="button" aria-pressed={(track?.role ?? null) === role} onClick={() => commands.updateTrack(trackId, { role })}>{t(label)}</button>
          ))}
        </div>
      </div>
      {track?.role === 'follower' && (
        <div className="hh-field">
          <span>{t('闪避强度（dB）')}</span>
          <div className="hh-segments">
            {DUCK_DEPTHS.map((db) => (
              <button key={db} type="button" aria-pressed={(track.audioRouting?.duckDepthDb ?? DEFAULT_DUCK_DEPTH) === db}
                onClick={() => commands.updateTrack(trackId, { audioRouting: { duckDepthDb: db } })}>{db}</button>
            ))}
          </div>
        </div>
      )}
      <button type="button" className="hh-disclosure" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="chevronDown" size={18} />{t('片段音量（{n}）', { n: clips.length })}
      </button>
      {expanded && clips.map((item) => <VolumeRow key={item.id} item={item} locked={locked} commands={commands} />)}
    </article>
  );
}

/** Volume of every clip that can make a sound, and each track's mute and ducking. */
export function MixerSheet({ state, commands, onClose }: MixerProps & { onClose: () => void }) {
  const t = useT();
  const history = useMemo(() => ({ begin: commands.beginHistoryGesture, end: commands.endHistoryGesture }), [commands]);
  const tracks = timelineTrackIds(state).map((id) => ({
    id,
    clips: state.items.filter((item) => item.track === id && (item.kind === 'audio' || item.kind === 'video'))
      .sort((a, b) => a.startFrame - b.startFrame),
  })).filter(({ clips }) => clips.length > 0);
  return (
    <SheetFrame id="mixer" title={t('混音')} onClose={onClose}>
      <HistoryGestureProvider value={history}>
        <div className="hh-mixer">
          {tracks.map(({ id, clips }) => <MixerTrack key={id} trackId={id} clips={clips} state={state} commands={commands} />)}
          {tracks.length === 0 && <div className="hh-empty"><Icon name="volume" size={28} /><p>{t('时间线上还没有带声音的片段')}</p></div>}
        </div>
      </HistoryGestureProvider>
    </SheetFrame>
  );
}
