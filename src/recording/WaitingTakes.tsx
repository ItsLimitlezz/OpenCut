import { useState } from 'react';
import { confirmDialog } from '../handheld/dialogs/dialogs';
import { useT } from '../i18n/locale';
import type { Take } from './takes';
import type { WaitingTake } from './useRecording';

interface Props {
  waiting: readonly WaitingTake[];
  onAdd: (take: Take) => void;
  onSave: (take: Take) => Promise<void>;
  onDrop: (id: string) => Promise<void>;
}

function WaitingCard({ one: { take, status, progress, problem }, onAdd, onSave, onDrop }: Omit<Props, 'waiting'> & { one: WaitingTake }) {
  const t = useT();
  const [isBusy, setIsBusy] = useState(false);
  if (status === 'adding') {
    return <div className="cc-record-card" role="status">
      <p>{t('正在添加录制内容… {percent}%', { percent: Math.round(progress * 100) })}</p>
      <progress value={progress} />
    </div>;
  }
  const when = new Date(take.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const save = async () => {
    setIsBusy(true);
    await onSave(take).finally(() => setIsBusy(false));
  };
  const drop = async () => {
    if (await confirmDialog(t('要丢弃这段录制吗？此操作无法撤销。'))) await onDrop(take.id);
  };
  return <div className="cc-record-card" role="alert">
    <p>{status === 'left' ? t('找到一段尚未添加到工程的录制（{when}）。', { when }) : t('录制内容没有添加成功，但仍保存在此浏览器中：{problem}', { problem: problem ?? '' })}</p>
    <div>
      <button type="button" className="cc-record-button" onClick={() => void drop()}>{t('丢弃')}</button>
      <button type="button" className="cc-record-button" disabled={isBusy} onClick={() => void save()}>{t('保存到此电脑')}</button>
      <button type="button" className="cc-record-button cc-record-main" onClick={() => onAdd(take)}>{t(status === 'left' ? '添加到工程' : '重试')}</button>
    </div>
  </div>;
}

/** Recordings on their way into the project, and those that did not get there. */
export function WaitingTakes({ waiting, ...actions }: Props) {
  if (!waiting.length) return null;
  return <div className="cc-record-cards cc-hosted-touch">
    {waiting.map((one) => <WaitingCard key={one.take.id} one={one} {...actions} />)}
  </div>;
}
