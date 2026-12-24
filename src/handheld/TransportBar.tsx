import { useEffect, useState, type RefObject } from 'react';
import type { PlayerRef } from '@remotion/player';
import { Icon, type IconName } from '../components/icons';
import { useT } from '../i18n/locale';
import { invokeAction } from '../shortcuts/actionRegistry';
import type { HandheldTimelineControl } from './timeline/HandheldTimeline';

interface TransportBarProps {
  playerRef: RefObject<PlayerRef | null>;
  /** The player only exists while the timeline has something on it. */
  hasItems: boolean;
  hasSelection: boolean;
  /** False while somebody else edits, or for a person who may only look. */
  canEdit: boolean;
  trimming: boolean;
  controlRef: RefObject<HandheldTimelineControl | null>;
  onClipMenu: (anchor: HTMLElement) => void;
  onFullTimeline: () => void;
}

function usePlaying(playerRef: RefObject<PlayerRef | null>, hasItems: boolean): boolean {
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const player = playerRef.current;
    if (!player) { setPlaying(false); return undefined; }
    const onPlay = () => setPlaying(true);
    const onStop = () => setPlaying(false);
    setPlaying(player.isPlaying());
    player.addEventListener('play', onPlay);
    player.addEventListener('pause', onStop);
    player.addEventListener('ended', onStop);
    return () => {
      player.removeEventListener('play', onPlay);
      player.removeEventListener('pause', onStop);
      player.removeEventListener('ended', onStop);
    };
  }, [playerRef, hasItems]);
  return playing;
}

export function TransportBar({
  playerRef, hasItems, hasSelection, canEdit, trimming, controlRef, onClipMenu, onFullTimeline,
}: TransportBarProps) {
  const t = useT();
  const playing = usePlaying(playerRef, hasItems);
  const cannotCut = !hasItems || !canEdit || trimming;
  const cannotChange = !hasSelection || !canEdit || trimming;
  const act = (id: string) => () => { invokeAction(id, undefined, 'toolbar'); };
  const step = (id: string, label: string, content: IconName | '−1' | '+1') => (
    <button type="button" className="hh-icon-button" aria-label={t(label)} disabled={!hasItems} onClick={act(id)}>
      {content === '−1' || content === '+1' ? <b>{content}</b> : <Icon name={content} size={20} />}
    </button>
  );
  return (
    <div className="hh-transport" role="toolbar" aria-label={t('播放和剪辑')}>
      <div className="hh-group">
        <button type="button" className="hh-tool" disabled={cannotCut} onClick={() => controlRef.current?.split()}>
          <Icon name="scissors" size={20} /><span>{t('切分')}</span>
        </button>
        <button type="button" className="hh-tool" disabled={cannotCut} aria-label={t('修剪片段开头')} onClick={() => controlRef.current?.beginTrim('left')}>
          <Icon name="trimStart" size={20} /><span>{t('开头')}</span>
        </button>
        <button type="button" className="hh-tool" disabled={cannotCut} aria-label={t('修剪片段结尾')} onClick={() => controlRef.current?.beginTrim('right')}>
          <Icon name="trimEnd" size={20} /><span>{t('结尾')}</span>
        </button>
      </div>
      <div className="hh-group hh-group-center">
        {step('prev-edit', '上一剪辑点', 'prev')}
        {step('seek-back', '后退 1 帧', '−1')}
        <button type="button" className="hh-play" data-hh-autofocus={hasItems || undefined} aria-label={playing ? t('暂停') : t('播放')} disabled={!hasItems} onClick={act('play-pause')}>
          <Icon name={playing ? 'pause' : 'play'} size={22} />
        </button>
        {step('seek-fwd', '前进 1 帧', '+1')}
        {step('next-edit', '下一剪辑点', 'next')}
      </div>
      <div className="hh-group hh-group-end">
        <button type="button" className="hh-icon-button" aria-label={t('删除')} disabled={cannotChange} onClick={act('delete')}><Icon name="trash" size={20} /></button>
        <button type="button" className="hh-icon-button" aria-label={t('片段菜单')} disabled={cannotChange} onClick={(event) => onClipMenu(event.currentTarget)}><Icon name="more" size={22} strokeWidth={3} /></button>
        <span className="hh-wide-only">
          <button type="button" className="hh-icon-button" aria-label={t('时间线缩小')} onClick={act('zoom-out')}><Icon name="zoomOut" size={20} /></button>
          <button type="button" className="hh-icon-button" aria-label={t('适配视图')} onClick={act('zoom-fit')}><Icon name="fit" size={20} /></button>
          <button type="button" className="hh-icon-button" aria-label={t('时间线放大')} onClick={act('zoom-in')}><Icon name="zoomIn" size={20} /></button>
          <button type="button" className="hh-icon-button" aria-label={t('完整时间线')} disabled={trimming} onClick={onFullTimeline}><Icon name="layoutPanel" size={20} /></button>
        </span>
      </div>
    </div>
  );
}
