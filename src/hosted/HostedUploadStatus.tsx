import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { openProjectId } from './availability';
import { hostedPage } from './hostedMode';
import {
  activeUploads, discardUpload, interruptedUploads, subscribeUploads, type StoredUpload,
} from './hostedUpload';
import { useSessionState } from './useHostedProjectSession';

const percent = (ratio: number): string => `${Math.floor(ratio * 100)}%`;

interface UploadStatusProps {
  /** Goes on with a file that an earlier visit left unfinished. Without it, only what is on its way is shown. */
  onChooseFile?: () => void;
}

function UploadStatus({ onChooseFile }: UploadStatusProps) {
  const t = useT();
  const { isViewer } = useSessionState();
  const active = useSyncExternalStore(subscribeUploads, activeUploads, activeUploads);
  const showsInterrupted = !!onChooseFile;
  const [interrupted, setInterrupted] = useState<readonly StoredUpload[]>([]);
  const [discarded, setDiscarded] = useState(0);
  // Again whenever a file begins or ends here, because that may have been one of these.
  useEffect(() => {
    if (isViewer || !showsInterrupted) return; // A viewer may not ask, and has none.
    const leaving = new AbortController();
    void interruptedUploads(openProjectId(), leaving.signal)
      .then((uploads) => { if (!leaving.signal.aborted) setInterrupted(uploads); })
      .catch(() => undefined); // Only a reminder: choosing the file goes on all the same.
    return () => leaving.abort();
  }, [active.length, discarded, isViewer, showsInterrupted]);
  if (!active.length && !interrupted.length) return null;
  return (
    <div className="cc-hosted-uploads cc-hosted-touch" style={list}>
      {active.map(({ key, name, ratio, waiting, finishing, cancel }) => (
        <div key={key} style={row}>
          <span title={name} style={nameStyle}>{name}</span>
          <span>
            {waiting ? t('连接已断开，恢复后自动继续 · {percent}', { percent: percent(ratio) })
              : finishing ? t('服务器正在处理…')
                : percent(ratio)}
          </span>
          <button type="button" onClick={cancel} style={action}>{t('取消')}</button>
        </div>
      ))}
      {interrupted.map(({ id, fileName, receivedBytes, sizeBytes }) => (
        <div key={id} style={row}>
          <span title={fileName} style={nameStyle}>{fileName}</span>
          <span>{t('上传中断于 {percent}。再次选择此文件即可继续。', { percent: percent(receivedBytes / sizeBytes) })}</span>
          <button type="button" onClick={onChooseFile} style={action}>{t('选择文件')}</button>
          <button type="button" style={{ ...action, color: theme.danger }} onClick={() => {
            void discardUpload(openProjectId(), id).catch(() => undefined).then(() => setDiscarded((count) => count + 1));
          }}>{t('放弃')}</button>
        </div>
      ))}
    </div>
  );
}

export function HostedUploadStatus(props: UploadStatusProps) {
  return hostedPage() ? <UploadStatus {...props} /> : null;
}

const list: CSSProperties = {
  flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 132, margin: '-4px 0 9px', overflowY: 'auto',
  fontSize: 11, color: theme.textDim,
};
const row: CSSProperties = {
  flexShrink: 0, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 8px', padding: '5px 8px',
  border: `0.5px solid ${theme.border}`, borderRadius: 5, background: theme.panelAlt,
};
const nameStyle: CSSProperties = {
  flex: '1 1 90px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: theme.text,
};
const action: CSSProperties = {
  font: 'inherit', minHeight: 22, padding: '0 6px', border: 0, borderRadius: 4, cursor: 'pointer',
  background: 'transparent', color: theme.textMuted,
};
