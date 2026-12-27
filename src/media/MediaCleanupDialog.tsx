// "Clean Assets" panel: scan after opening - first clear the orphan project documents (smoke/old test residue),
// Then list the uploaded files that are not referenced by all projects, check and delete them in batches (disk + IDB cache).
// On a server, which does the search itself, only an administrator gets here, and is asked once more.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { theme, themeAlpha } from '../theme';
import { useT } from '../i18n/locale';
import { errorText } from '../i18n/message';
import { Icon } from '../components/icons';
import { useDialogKeyboard } from '../hosted/dialogKeyboard';
import { hostedPage } from '../hosted/hostedMode';
import { messageOf } from '../hosted/retry';
import { scanUnreferenced, deleteUploadFiles, type UploadFileInfo } from '../persist/mediaCleanup';

interface MediaCleanupDialogProps {
  onClose: () => void;
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function fmtDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function MediaCleanupDialog({ onClose }: MediaCleanupDialogProps) {
  const t = useT();
  const [files, setFiles] = useState<UploadFileInfo[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const isHosted = hostedPage() !== null;
  const dialogRef = useDialogKeyboard(() => (isAsking ? setIsAsking(false) : onClose()));

  const rescan = useCallback(async () => {
    setFiles(null);
    try {
      const scan = await scanUnreferenced();
      setFiles(scan.files);
      setPicked(new Set(scan.files.map((f) => f.name)));
      if (scan.orphanDocsPurged > 0) setNote(t('已顺手清掉 {n} 份孤儿工程文档(测试残留)', { n: scan.orphanDocsPurged }));
    } catch (err) {
      setFiles([]);
      setNote(t('扫描失败:{msg}', { msg: isHosted ? messageOf(err) : errorText(err) }));
    }
  }, [isHosted, t]);
  useEffect(() => { void rescan(); }, [rescan]);

  const pickedBytes = useMemo(
    () => (files ?? []).filter((f) => picked.has(f.name)).reduce((s, f) => s + f.bytes, 0),
    [files, picked],
  );

  const toggle = (name: string) => {
    setIsAsking(false);
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const removePicked = async () => {
    if (!files || picked.size === 0) return;
    if (isHosted && !isAsking) return setIsAsking(true);
    setIsAsking(false);
    setBusy(true);
    try {
      const { deleted: ok, kept, failed: fail } = await deleteUploadFiles(files.filter((f) => picked.has(f.name)).map((f) => f.name));
      setNote([
        fail ? t('已删 {ok} 个,{fail} 个失败', { ok, fail }) : t('已删 {n} 个文件', { n: ok }),
        ...(kept ? [t('{n} 个文件已被使用，因此保留', { n: kept })] : []),
      ].join(' · '));
      await rescan();
    } catch (err) {
      setNote(messageOf(err)); // Only a server fails as a whole. Some may be gone, so look again by hand.
    }
    setBusy(false);
  };

  return (
    <div className="cc-float" style={overlay} onClick={onClose}>
      <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('清理素材')} aria-busy={busy || files === null} tabIndex={-1} style={panel} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
          <span style={{ color: theme.accent, display: 'inline-flex' }}><Icon name="trash" size={15} /></span>
          <b style={{ fontSize: 13.5 }}>{t('清理素材')}</b>
          <span style={{ color: theme.textDim, fontSize: 12 }}>{t('列出所有工程都不引用的上传文件')}</span>
          <button onClick={onClose} style={{ ...miniBtn, marginLeft: 'auto' }} title={t('关闭')} aria-label={t('关闭')}>✕</button>
        </div>
        {isHosted && (
          <p style={about}>
            {t('服务器检查了所有人的工程（包括回收站和已保存的版本）、任务、提案和扩展。一天之内上传的文件，以及刚被彻底删除的工程的文件，不会列出。服务器的备份不受影响。')}
          </p>
        )}

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '6px 8px' }}>
          {files === null && <div style={hint}>{t('扫描中…(逐工程收集引用)')}</div>}
          {files !== null && files.length === 0 && <div style={hint}>{t('没有无主素材,盘上很干净 ✨')}</div>}
          {files?.map((f) => (
            <label key={f.name} style={row}>
              <input type="checkbox" aria-label={f.name} disabled={busy} checked={picked.has(f.name)} onChange={() => toggle(f.name)} style={{ accentColor: theme.accent }} />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5 }}>{f.name}</span>
              {f.isReference && <span style={{ ...cell, width: 'auto' }} title={t('只删除链接，原文件保留')}>{t('链接')}</span>}
              <span style={cell}>{fmtBytes(f.bytes)}</span>
              <span style={{ ...cell, minWidth: 76, whiteSpace: 'nowrap' }}>{fmtDate(f.mtimeMs)}</span>
            </label>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 16px', borderTop: `0.5px solid ${theme.border}` }}>
          {isAsking
            ? <span role="alert" style={{ color: theme.danger, fontSize: 12 }}>{t('这些文件会从服务器上永久删除，无法恢复。')}</span>
            : note && <span role="status" style={{ color: theme.textDim, fontSize: 12, ...(isHosted ? { overflowWrap: 'anywhere' } : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }) }}>{note}</span>}
          <span style={{ marginLeft: 'auto', color: theme.textDim, fontSize: 12, flexShrink: 0 }}>
            {t('已选 {n} 个 · {size}', { n: picked.size, size: fmtBytes(pickedBytes) })}
          </span>
          <button onClick={() => void removePicked()} disabled={busy || picked.size === 0} style={dangerBtn}>
            {busy ? t('删除中…') : isAsking ? t('确认删除') : t('删除所选')}
          </button>
        </div>
      </div>
    </div>
  );
}

const overlay: React.CSSProperties = {
  position: 'fixed', inset: 0, zIndex: 120, background: themeAlpha.shadow(0.55),
  display: 'grid', placeItems: 'center',
};
const panel: React.CSSProperties = {
  width: 560, maxWidth: 'calc(100vw - 48px)', maxHeight: 'calc(100vh - 96px)',
  display: 'flex', flexDirection: 'column',
    background: theme.panel, border: `0.5px solid ${theme.borderLight}`, borderRadius: 6,
  boxShadow: `0 24px 64px ${themeAlpha.shadow(0.5)}`, color: theme.text,
};
const about: React.CSSProperties = { margin: 0, padding: '10px 16px 4px', fontSize: 12, lineHeight: 1.5, color: theme.textDim };
const hint: React.CSSProperties = { padding: '28px 12px', textAlign: 'center', color: theme.textDim, fontSize: 12.5 };
const row: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 10, padding: '6px 10px', borderRadius: 6, cursor: 'pointer',
};
const cell: React.CSSProperties = { color: theme.textDim, fontSize: 11.5, fontVariantNumeric: 'tabular-nums', flexShrink: 0, width: 64, textAlign: 'right' };
const miniBtn: React.CSSProperties = { background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', fontSize: 13, padding: '2px 6px', borderRadius: 5 };
const dangerBtn: React.CSSProperties = {
  background: theme.accent, border: 'none', color: theme.onAccent, cursor: 'pointer',
  fontSize: 12.5, padding: '6px 14px', borderRadius: 4, flexShrink: 0,
};
