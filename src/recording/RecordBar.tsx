import { useEffect, useRef, useState } from 'react';
import { Icon } from '../components/icons';
import { confirmDialog } from '../handheld/dialogs/dialogs';
import { focusElement, isPadInUse } from '../handheld/focus/focusables';
import { useDialogKeyboard } from '../hosted/dialogKeyboard';
import { useT } from '../i18n/locale';
import { AudioLevel } from './AudioLevel';
import { LiveVideo } from './LiveVideo';
import {
  cancelCountdown, discardRecording, elapsed, finishRecording, pauseRecording, resumeRecording, runningSources, useRecorder,
} from './recorder';

const two = (value: number) => String(value).padStart(2, '0');

export function clockText(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}:` : ''}${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}

function Elapsed() {
  const [shown, setShown] = useState(elapsed);
  useEffect(() => {
    const timer = setInterval(() => setShown(elapsed()), 250);
    return () => clearInterval(timer);
  }, []);
  return <time>{clockText(shown)}</time>;
}

function Countdown() {
  const t = useT();
  const { countdown } = useRecorder();
  const { camera } = runningSources();
  const dialog = useDialogKeyboard(cancelCountdown);
  return <div ref={dialog} className="cc-record-countdown" role="dialog" aria-modal="true" aria-label={t('录制')} tabIndex={-1}>
    {camera && <LiveVideo stream={camera} />}
    <time role="status">{countdown}</time>
    <button type="button" className="cc-record-button" onClick={cancelCountdown}>{t('取消')}</button>
  </div>;
}

function Controls() {
  const t = useT();
  const { phase } = useRecorder();
  const { camera, microphone } = runningSources();
  const done = useRef<HTMLButtonElement>(null);
  // Somebody comes back from a game with a controller, and one press ends it.
  useEffect(() => { if (isPadInUse() && done.current) focusElement(done.current); }, []);
  const discard = async () => {
    if (await confirmDialog(t('要丢弃这段录制吗？此操作无法撤销。'))) await discardRecording();
  };
  const isPaused = phase === 'paused';
  const isEnding = phase === 'finishing';
  return <div className="cc-record-bar cc-hosted-touch" role="group" aria-label={t('录制')} data-phase={phase}>
    {camera && <LiveVideo stream={camera} />}
    <div className="cc-record-controls">
      <i className="cc-record-dot" />
      <Elapsed />
      {microphone && <AudioLevel stream={microphone} label={t('麦克风音量')} />}
      <button type="button" className="cc-record-button" disabled={isEnding} aria-label={isPaused ? t('继续录制') : t('暂停录制')} title={isPaused ? t('继续录制') : t('暂停录制')}
        onClick={isPaused ? resumeRecording : pauseRecording}><Icon name={isPaused ? 'record' : 'pause'} size={16} /></button>
      <button type="button" className="cc-record-button" disabled={isEnding} aria-label={t('丢弃录制')} title={t('丢弃录制')} onClick={() => void discard()}>
        <Icon name="trash" size={16} /></button>
      <button ref={done} type="button" className="cc-record-button cc-record-stop" disabled={isEnding} onClick={() => void finishRecording()}>
        <Icon name="check" size={16} />{t(isEnding ? '正在保存…' : '完成')}</button>
    </div>
  </div>;
}

/** The recording that is about to start or runs. It is there on every page of the editor until the recording ends. */
export function RecordBar() {
  const { phase } = useRecorder();
  if (phase === 'idle' || phase === 'opening') return null;
  return phase === 'counting' ? <Countdown /> : <Controls />;
}
