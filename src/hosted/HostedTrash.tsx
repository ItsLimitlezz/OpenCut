import { useCallback, useEffect, useState } from 'react';
import { TRASH_PATH, type TrashedProject } from '../../shared/hosted-editor';
import { backdrop, card, emptyState, folderBtn, iconBtn, relTime, row } from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { useDialogKeyboard } from './dialogKeyboard';
import { callRoute } from './headlessClient';
import { messageOf } from './retry';

/** Says what is lost. Nothing has the focus but the way out. */
function PurgeQuestion({ projects, others, onCancel, onPurge }: {
  projects: readonly TrashedProject[]; others: number; onCancel: () => void; onPurge: () => void;
}) {
  const t = useT();
  return (
    <div role="alertdialog" aria-label={t('彻底删除')} style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 16, fontSize: 12.5, lineHeight: 1.6, overflowY: 'auto' }}>
      <b style={{ fontSize: 13.5, overflowWrap: 'anywhere' }}>
        {projects.length === 1 ? t('彻底删除「{name}」？', { name: projects[0]!.name }) : t('彻底删除回收站中的 {n} 个工程？', { n: projects.length })}
      </b>
      {projects.length > 1 && <span style={{ overflowWrap: 'anywhere' }}>{projects.map(({ name }) => name).join(' · ')}</span>}
      <span>{t('以下内容会丢失且无法恢复：工程及其所有版本、与 Agent 的对话、待批准的提案，以及保存在服务器上的导出文件。正在进行的任务会被取消。')}</span>
      <span style={{ color: theme.textDim }}>{t('其他工程都不使用的媒体文件会在一天后删除，届时才会释放空间。服务器的备份不受影响。')}</span>
      {others > 0 && <span style={{ color: theme.textDim }}>{t('另外 {n} 个工程会保留，因为只有它们的所有者或管理员才能彻底删除。', { n: others })}</span>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" autoFocus onClick={onCancel} style={folderBtn}>{t('取消')}</button>
        <button type="button" onClick={onPurge} style={{ ...folderBtn, color: theme.danger }}>{t('彻底删除')}</button>
      </div>
    </div>
  );
}

/** The deleted projects of this person, which a server keeps. */
export function HostedTrash({ onRestore, style }: { onRestore: (id: string) => Promise<void>; style: React.CSSProperties }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<readonly TrashedProject[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What the person is asked about. */
  const [asked, setAsked] = useState<{ readonly projects: readonly TrashedProject[]; readonly others: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => {
    if (asked) return setAsked(null); // Escape answers the question first.
    setOpen(false);
  };
  const dialogRef = useDialogKeyboard(close, open);

  const load = useCallback(async () => {
    try {
      setProjects((await callRoute<{ projects: TrashedProject[] }>(TRASH_PATH)).projects);
    } catch (reason) {
      setError(messageOf(reason));
    }
  }, []);
  useEffect(() => {
    if (!open) return;
    setError(null);
    void load();
  }, [load, open]);
  // The button that had the focus is gone after an answer.
  useEffect(() => { if (open && !asked && !busy) dialogRef.current?.focus(); }, [asked, busy, dialogRef, open]);

  const restore = async (id: string) => {
    setError(null);
    await onRestore(id);
    await load();
  };
  const purge = async (chosen: readonly TrashedProject[]) => {
    setAsked(null);
    setError(null);
    setBusy(true);
    const failures: string[] = [];
    for (const { id, name } of chosen) {
      await callRoute(TRASH_PATH, { body: { projectId: id } }).catch((reason: unknown) => { failures.push(`${name}: ${messageOf(reason)}`); });
    }
    await load();
    if (failures.length) setError(failures.join('\n'));
    setBusy(false);
  };
  const mine = projects?.filter(({ mayPurge }) => mayPurge) ?? [];

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} style={style}><Icon name="trash" size={13} /> {t('回收站')}</button>
      {open && (
        <div onClick={close} style={backdrop}>
          <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('回收站')} aria-busy={busy} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, outline: 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('回收站')}</span>
              {!asked && mine.length > 0 && (
                <button type="button" disabled={busy} onClick={() => setAsked({ projects: mine, others: projects!.length - mine.length })} style={{ ...folderBtn, color: theme.danger }}>
                  {busy ? t('删除中…') : t('清空回收站')}
                </button>
              )}
              <button type="button" onClick={() => setOpen(false)} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
            </div>
            {asked ? <PurgeQuestion {...asked} onCancel={() => setAsked(null)} onPurge={() => void purge(asked.projects)} /> : (
              <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 120 }}>
                {error && <div role="alert" style={{ fontSize: 12.5, color: theme.danger, whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{error}</div>}
                {!projects && !error && <div style={emptyState}>{t('加载中…')}</div>}
                {projects?.length === 0 && <div style={emptyState}>{t('回收站是空的')}</div>}
                {projects?.map((project) => (
                  <div key={project.id} style={row}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div title={project.name} style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.name}</div>
                      <div style={{ fontSize: 11, color: theme.textDim }}>{relTime(project.deletedAt)}</div>
                    </div>
                    <button type="button" disabled={busy} onClick={() => void restore(project.id)} style={folderBtn}>{t('恢复')}</button>
                    {project.mayPurge && (
                      <button type="button" disabled={busy} onClick={() => setAsked({ projects: [project], others: 0 })} style={{ ...folderBtn, color: theme.danger }}>{t('彻底删除')}</button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
