import { useEffect } from 'react';
import type { ServerUpdate, ServerVersion } from '../../shared/hosted-editor';
import { backdrop, card, iconBtn } from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { getLocale, useT } from '../i18n/locale';
import { theme } from '../theme';
import { useDialogKeyboard } from './dialogKeyboard';
import { reloadPage } from './newBuild';
import { NoteButton } from './notes';
import { askForUpdate, loadUpdate, useServerUpdate } from './serverUpdate';

const dateOf = ({ date }: ServerVersion) => (
  new Date(date).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }));

function errorText(t: ReturnType<typeof useT>, error: NonNullable<ServerUpdate['error']>): string {
  switch (error) {
    case 'offline': return t('服务器无法连接到代码仓库。请检查它的网络连接后重试。');
    case 'own-changes': return t('服务器上的程序文件被手动修改过，因此无法在此更新。请在服务器上更新。');
    case 'no-branch': return t('服务器所跟踪的分支已不存在，因此没有可用的更新。请在服务器上切换分支。');
    case 'failed': return t('上次更新失败，服务器仍在运行之前的版本。');
  }
}

function NotSetUp() {
  const t = useT();
  return (
    <>
      <p style={text}>{t('要在此更新服务器，请先在服务器的程序文件夹中运行一次：')}</p>
      <code style={code}>./docker/update-helper.sh install</code>
    </>
  );
}

function Status({ status }: { status: ServerUpdate }) {
  const t = useT();
  const { installed, latest, titles, count, error, detail, building, jobs } = status;
  return (
    <>
      {installed && <p style={text}>{t('当前版本：{date}', { date: dateOf(installed) })}</p>}
      {latest && <p style={{ ...text, color: theme.text, fontWeight: 600 }}>{t('新版本：{date}', { date: dateOf(latest) })}</p>}
      {!latest && !error && <p style={text}>{building ? t('新版本正在构建，几分钟后即可安装。') : t('服务器已是最新版本。')}</p>}
      {error && <p role="alert" style={{ ...text, color: theme.danger }}>{errorText(t, error)}</p>}
      {error === 'failed' && detail.length > 0 && <pre style={code}>{detail.join('\n')}</pre>}
      {latest && titles.length > 0 && (
        <details>
          <summary style={{ ...text, cursor: 'pointer' }}>{t('更新内容（{n}）', { n: count })}</summary>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>{titles.map((title, index) => <li key={index} style={text}>{title}</li>)}</ul>
        </details>
      )}
      {latest && <p style={text}>{t('更新期间编辑器会有几分钟无法使用。更新前会自动备份，工程和账户都会保留。如果新版本无法启动，服务器会恢复之前的版本。')}</p>}
      {latest && jobs > 0 && <p style={text}>{t('有 {n} 个任务正在进行，更新后会自动继续。', { n: jobs })}</p>}
    </>
  );
}

/** For administrators. The work is done by docker/update-helper.sh on the machine of the server. */
export function HostedUpdate({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { status, from, result, error } = useServerUpdate();
  const dialogRef = useDialogKeyboard(onClose);
  useEffect(() => { void loadUpdate(); }, []);
  const isUpdating = from !== null || status?.phase === 'updating';
  const isChecking = status?.phase === 'checking';
  const isIdle = !isUpdating && result !== 'done' && result !== 'overdue' && status?.helper;
  return (
    <div onClick={onClose} style={backdrop}>
      <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('更新服务器')} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, outline: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
          <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('更新服务器')}</span>
          <button type="button" onClick={onClose} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
        </div>
        <div aria-live="polite" style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {error && <p role="alert" style={{ ...text, color: theme.danger }}>{error}</p>}
          {!status && !error && <p style={text}>{t('加载中…')}</p>}
          {isUpdating && <p style={text}>{t('正在更新服务器，需要几分钟。你可以关闭此窗口，更新会继续进行。')}</p>}
          {result === 'done' && <p style={text}>{t('服务器已更新。重新加载页面即可使用新版本。')}</p>}
          {result === 'overdue' && <p role="alert" style={{ ...text, color: theme.danger }}>{t('更新时间过长。请在服务器上查看日志：')} docker/.update-log</p>}
          {status && !status.helper && !isUpdating && !result && <NotSetUp />}
          {isIdle && <Status status={status} />}
          {(isIdle || result === 'done') && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              {isIdle && <NoteButton disabled={isChecking} onClick={() => void askForUpdate('check')}>{isChecking ? t('检查中…') : t('检查更新')}</NoteButton>}
              {isIdle && status.latest && <NoteButton isMain disabled={isChecking} onClick={() => void askForUpdate('update')}>{t('立即更新')}</NoteButton>}
              {result === 'done' && <NoteButton isMain onClick={() => void reloadPage()}>{t('重新加载')}</NoteButton>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const text: React.CSSProperties = { margin: 0, fontSize: 12.5, lineHeight: 1.5, color: theme.textDim };
const code: React.CSSProperties = {
  margin: 0, padding: '8px 10px', fontSize: 11.5, borderRadius: 4, userSelect: 'text', overflowX: 'auto', whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere', background: theme.panelAlt, border: `0.5px solid ${theme.border}`, color: theme.text,
};
