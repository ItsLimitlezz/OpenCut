import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  backdrop, card, emptyState, fmtSize, folderBtn, iconBtn, relTime, row,
} from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { ExportQaCard } from '../export/ExportDialogParts';
import type { ExportQaUiState } from '../export/exportWorkflowTypes';
import { TopBarIconButton } from '../components/TopBarIconButton';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { useDialogKeyboard } from './dialogKeyboard';
import { deleteHostedExport, listHostedExports, readExportCheck, type HostedArtifact } from './hostedExport';
import { messageOf } from './retry';
import { useSessionState } from './useHostedProjectSession';

/** The finished exports of a project. They are on the server, so every browser and every member sees them. */
export function HostedExports({ projectId }: { projectId: string }) {
  const t = useT();
  const { isViewer } = useSessionState();
  const [open, setOpen] = useState(false);
  const [exports, setExports] = useState<readonly HostedArtifact[] | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<{ id: string; found: ExportQaUiState } | null>(null);
  const close = () => setOpen(false);
  const dialogRef = useDialogKeyboard(close, open);

  const load = useCallback(async () => {
    setError(null);
    try {
      setExports(await listHostedExports(projectId));
    } catch (reason) {
      setError(messageOf(reason));
    }
  }, [projectId]);
  useEffect(() => { if (open) void load(); }, [load, open]);

  const showCheck = async (artifactId: string) => {
    if (check?.id === artifactId) return setCheck(null);
    setCheck(null);
    try {
      setCheck({ id: artifactId, found: await readExportCheck(projectId, artifactId) });
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  const remove = async (artifactId: string) => {
    if (confirmId !== artifactId) return setConfirmId(artifactId);
    setConfirmId(null);
    try {
      await deleteHostedExport(projectId, artifactId);
      await load();
    } catch (reason) {
      setError(messageOf(reason));
    }
  };

  return (
    <>
      <TopBarIconButton icon="download" label={t('导出历史')} onClick={() => setOpen(true)} />
      {open && (
        <div onClick={close} style={backdrop}>
          <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('导出历史')} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, outline: 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
              <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="download" size={17} /></span>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('导出历史')}</span>
              <button type="button" onClick={close} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
            </div>
            <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 120 }}>
              {error && <div role="alert" style={{ fontSize: 12.5, color: theme.danger }}>{error}</div>}
              {!exports && !error && <div style={emptyState}>{t('加载中…')}</div>}
              {exports?.length === 0 && <div style={emptyState}>{t('还没有导出记录')}</div>}
              {exports?.map(({ id, name, sizeBytes, createdAt, downloadPath, check: result }) => (
                <Fragment key={id}>
                  <div style={row}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div title={name} style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</div>
                      <div style={{ fontSize: 11, color: theme.textDim }}>{fmtSize(sizeBytes)} · {relTime(createdAt)}</div>
                    </div>
                    {result && <button type="button" aria-expanded={check?.id === id} onClick={() => void showCheck(id)}
                      style={{ ...folderBtn, ...(result === 'passed' ? {} : { color: theme.text }) }}>
                      <Icon name={result === 'passed' ? 'check' : 'info'} size={14} />{t('质量检查')}
                    </button>}
                    <a href={downloadPath} download style={{ ...folderBtn, textDecoration: 'none' }}>
                      <Icon name="download" size={14} />{t('下载')}
                    </a>
                    {!isViewer && <button type="button" onClick={() => void remove(id)} style={{ ...folderBtn, color: theme.danger }}>
                      {confirmId === id ? t('确认删除') : t('删除')}
                    </button>}
                  </div>
                  {check?.id === id && <ExportQaCard qa={check.found} />}
                </Fragment>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
