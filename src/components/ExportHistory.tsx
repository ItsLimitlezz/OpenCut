import { useEffect, useState } from 'react';
import { theme } from '../theme';
import { Icon } from './icons';
import { TopBarIconButton } from './TopBarIconButton';
import { listExportHistory, clearExportHistory, type ExportRecord } from '../persist/exportHistoryStore';
import { useT } from '../i18n/locale';
import {
  backdrop, card, emptyState, fmtSize, folderBtn, ghostBtn, iconBtn, relTime, row,
} from './exportHistoryView';
import { tMessage } from '../i18n/message';

// Export history. Self-contained: renders its own topbar trigger
// button AND the popover. GLOBAL history (single-user app) — loads straight from
// IDB, takes ZERO props, so it can drop into the TopBar with no wiring.

function meta(r: ExportRecord): string {
  const size = fmtSize(r.sizeBytes);
  return [r.format.toUpperCase(), r.codec, size].filter(Boolean).join(' · ');
}

export function ExportHistory() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [records, setRecords] = useState<ExportRecord[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    listExportHistory().then((list) => { if (!cancelled) { setRecords(list); setLoading(false); } });
    return () => { cancelled = true; };
  }, [open]);

  const handleClear = async () => {
    await clearExportHistory();
    setRecords([]);
  };

  return (
    <>
      <TopBarIconButton icon="download" label={t('导出历史')} onClick={() => setOpen(true)} />

      {open && (
        <div className="cc-float" onClick={() => setOpen(false)} style={backdrop}>
          <div onClick={(e) => e.stopPropagation()} style={card}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
              <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="download" size={17} /></span>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{t('导出历史')}</span>
              <button onClick={() => setOpen(false)} title={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
            </div>

            <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, minHeight: 120 }}>
              {loading ? (
                <div style={emptyState}>{t('加载中…')}</div>
              ) : records.length === 0 ? (
                <div style={emptyState}>{t('还没有导出记录')}</div>
              ) : (
                records.map((r) => (
                  <div key={r.id} style={row}>
                    <span style={{ color: theme.textDim, lineHeight: 0 }}><Icon name="clock" size={14} /></span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tMessage(r.name)}</div>
                      <div style={{ fontSize: 11, color: theme.textDim }}>{meta(r)} · {relTime(r.createdAt)}</div>
                    </div>
                    {r.destinationId && window.openChatCutDesktop?.revealExport && (
                      <button type="button" onClick={() => {
                        void window.openChatCutDesktop?.revealExport(r.destinationId!, r.name).catch(() => undefined);
                      }}
                        aria-label={t('打开文件夹')} title={t('打开文件夹')} style={folderBtn}>
                        <Icon name="folder" size={14} />
                        <span>{t('打开文件夹')}</span>
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '12px 16px', borderTop: `0.5px solid ${theme.border}` }}>
              <button onClick={handleClear} disabled={records.length === 0} style={{ ...ghostBtn, opacity: records.length === 0 ? 0.4 : 1, cursor: records.length === 0 ? 'default' : 'pointer' }}>
                {t('清空历史')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
