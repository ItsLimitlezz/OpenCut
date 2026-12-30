import { useEffect, useState } from 'react';
import { Icon, type IconName } from '../components/icons';
import { useDialogKeyboard } from '../hosted/dialogKeyboard';
import { useT } from '../i18n/locale';
import { AudioLevel } from './AudioLevel';
import {
  canRecord, canRecordScreen, listDevices, openCamera, openMicrophone, stopStream, type Device,
} from './devices';
import { LiveVideo } from './LiveVideo';
import { closeChoice, isRecordingWith, startRecording, useRecorder } from './recorder';
import { loadSettings, type RecordSettings } from './settings';

type Asked = 'camera' | 'microphone';
const OPEN = { camera: openCamera, microphone: openMicrophone };
const KIND = { camera: 'videoinput', microphone: 'audioinput' } as const;

/** Opens a camera or microphone while the person chooses, so that they see and hear what will be recorded. */
function usePreview(source: Asked, isOn: boolean, id: string | undefined) {
  const [stream, setStream] = useState<MediaStream>();
  const [problem, setProblem] = useState<string | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  useEffect(() => {
    if (!isOn) return;
    let isGone = false;
    let opened: MediaStream | undefined;
    const refresh = () => void listDevices(KIND[source]).then((found) => { if (!isGone) setDevices(found); });
    OPEN[source](id).then((next) => {
      if (isGone) return stopStream(next);
      opened = next;
      setStream(next);
      refresh();
    }, (error: Error) => { if (!isGone) setProblem(error.message); });
    navigator.mediaDevices.addEventListener('devicechange', refresh);
    return () => {
      isGone = true;
      navigator.mediaDevices.removeEventListener('devicechange', refresh);
      setStream(undefined);
      setProblem(null);
      if (opened && !isRecordingWith(opened)) stopStream(opened);
    };
  }, [source, isOn, id]);
  const current = id ?? stream?.getTracks()[0]?.getSettings().deviceId;
  return { stream, problem, devices, current };
}

const SOURCES: ReadonlyArray<{ name: 'screen' | Asked; icon: IconName; label: string }> = [
  { name: 'screen', icon: 'screen', label: '屏幕' },
  { name: 'camera', icon: 'video', label: '摄像头' },
  { name: 'microphone', icon: 'mic', label: '麦克风' },
];

function Choices({ isBusy, close }: { isBusy: boolean; close: () => void }) {
  const t = useT();
  const { problem: failed } = useRecorder();
  const [settings, setSettings] = useState<RecordSettings>(() => {
    const last = loadSettings();
    return canRecordScreen() ? last : { ...last, screen: false };
  });
  const change = (patch: Partial<RecordSettings>) => setSettings((now) => ({ ...now, ...patch }));
  const { screen, camera, microphone, computerSound, countdown } = settings;
  const cameraPreview = usePreview('camera', camera, settings.cameraId);
  const voicePreview = usePreview('microphone', microphone, settings.microphoneId);
  const problem = failed?.text ?? cameraPreview.problem ?? voicePreview.problem;
  const isReady = (screen || camera || microphone)
    && (!camera || !!cameraPreview.stream) && (!microphone || !!voicePreview.stream);

  return <>
    <div className="cc-record-choices">
      {camera && (
        <div className="cc-record-stage">{cameraPreview.stream && <LiveVideo stream={cameraPreview.stream} />}</div>
      )}
      <div className="cc-record-sources">
        {SOURCES.filter(({ name }) => name !== 'screen' || canRecordScreen()).map(({ name, icon, label }) => (
          <button key={name} type="button" aria-pressed={settings[name]} disabled={isBusy} onClick={() => change({ [name]: !settings[name] })}>
            <Icon name={icon} size={20} />{t(label)}
          </button>
        ))}
      </div>
      {screen && (
        <label className="cc-record-check">
          <input type="checkbox" checked={computerSound} disabled={isBusy} onChange={(event) => change({ computerSound: event.target.checked })} />
          {t('同时录制电脑的声音')}
        </label>
      )}
      {camera && cameraPreview.devices.length > 1 && (
        <label className="cc-record-device"><span>{t('摄像头')}</span>
          <select value={cameraPreview.current} disabled={isBusy} onChange={(event) => change({ cameraId: event.target.value })}>
            {cameraPreview.devices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
      )}
      {microphone && (
        <div className="cc-record-device"><span>{t('麦克风')}</span>
          {voicePreview.devices.length > 1 && (
            <select aria-label={t('麦克风')} value={voicePreview.current} disabled={isBusy} onChange={(event) => change({ microphoneId: event.target.value })}>
              {voicePreview.devices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          )}
          <AudioLevel stream={voicePreview.stream} label={t('麦克风音量')} />
        </div>
      )}
      <label className="cc-record-check">
        <input type="checkbox" checked={countdown} disabled={isBusy} onChange={(event) => change({ countdown: event.target.checked })} />
        {t('开始前倒数 3 秒')}
      </label>
      {screen && camera && <p>{t('屏幕和摄像头会成为两个片段。摄像头画面放在右下角，之后可以移动或放大。')}</p>}
      {problem && <p role="alert">{problem}</p>}
    </div>
    <footer>
      <span>{screen ? t('下一步由你选择要录制的屏幕、窗口或标签页。') : ''}</span>
      <button type="button" className="cc-record-cancel" disabled={isBusy} onClick={close}>{t('取消')}</button>
      <button type="button" className="cc-record-start" disabled={isBusy || !isReady}
        onClick={() => void startRecording(settings, { camera: cameraPreview.stream, microphone: voicePreview.stream })}>
        <Icon name="record" size={16} />{t('开始录制')}
      </button>
    </footer>
  </>;
}

/** What to record, with a look at the camera and the level of the microphone. */
export function RecordDialog() {
  const t = useT();
  const isBusy = useRecorder().phase !== 'idle';
  const close = () => { if (!isBusy) closeChoice(); };
  const dialog = useDialogKeyboard(close);
  return <div className="cc-modal-backdrop" onClick={close}>
    <div ref={dialog} className="cc-mobile-upload-dialog cc-hosted-touch cc-record-dialog" role="dialog" aria-modal="true" aria-label={t('录制')} tabIndex={-1} onClick={(event) => event.stopPropagation()}>
      <header><strong>{t('录制')}</strong>
        <button type="button" onClick={close} aria-label={t('关闭')}><Icon name="x" size={18} /></button>
      </header>
      {canRecord() ? <Choices isBusy={isBusy} close={close} /> : (
        <div className="cc-record-choices"><p role="alert">{t('浏览器不允许此页面录制。请通过 https 打开编辑器，或使用较新的 Chrome、Edge、Safari 或 Firefox。')}</p></div>
      )}
    </div>
  </div>;
}
