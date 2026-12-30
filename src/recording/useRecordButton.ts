import { useT } from '../i18n/locale';
import { chooseRecording, finishRecording, useRecorder } from './recorder';

/** The button that opens the window for recording, and ends the recording that runs. */
export function useRecordButton(canEdit: boolean) {
  const t = useT();
  const { phase } = useRecorder();
  const isRunning = phase === 'recording' || phase === 'paused';
  return {
    icon: 'record',
    active: isRunning,
    disabled: !canEdit || (phase !== 'idle' && !isRunning),
    title: isRunning ? t('完成录制') : t('录制屏幕、摄像头或声音'),
    onClick: isRunning ? () => void finishRecording() : chooseRecording,
  } as const;
}
