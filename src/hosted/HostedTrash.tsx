import { useCallback, useEffect, useState } from 'react';
import { backdrop, card, emptyState, folderBtn, iconBtn, relTime, row } from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import { listProjects } from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import { theme } from '../theme';
import { useDialogKeyboard } from './dialogKeyboard';
import { messageOf } from './retry';

/** The deleted projects of this person, which a server keeps. */
export function HostedTrash({ onRestore, style }: { onRestore: (id: string) => Promise<void>; style: React.CSSProperties }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<readonly ProjectMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => setOpen(false);
  const dialogRef = useDialogKeyboard(close, open);

  const load = useCallback(async () => {
    setError(null);
    try {
      setProjects((await listProjects({ includeDeleted: true })).filter(({ deletedAt }) => deletedAt));
    } catch (reason) {
      setError(messageOf(reason));
    }
  }, []);
  useEffect(() => { if (open) void load(); }, [load, open]);

  return (
    <>
      <button type="button" onClick={() => setOpen(true)} style={style}><Icon name="trash" size={13} /> {t('回收站')}</button>
      {open && (
        <div onClick={close} style={backdrop}>
          <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('回收站')} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, outline: 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('回收站')}</span>
              <button type="button" onClick={close} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
            </div>
            <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 120 }}>
              {error && <div role="alert" style={{ fontSize: 12.5, color: theme.danger }}>{error}</div>}
              {!projects && !error && <div style={emptyState}>{t('加载中…')}</div>}
              {projects?.length === 0 && <div style={emptyState}>{t('回收站是空的')}</div>}
              {projects?.map(({ id, name, deletedAt }) => (
                <div key={id} style={row}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div title={name} style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
                    <div style={{ fontSize: 11, color: theme.textDim }}>{relTime(deletedAt!)}</div>
                  </div>
                  <button type="button" onClick={() => void onRestore(id).then(load)} style={folderBtn}>{t('恢复')}</button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
