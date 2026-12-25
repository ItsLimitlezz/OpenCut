// What both lists of exports show alike: the one of this machine and the one of a server.
import type { CSSProperties } from 'react';
import { t } from '../i18n/locale';
import { theme, themeAlpha } from '../theme';

/** "Just / N minutes ago / N hours ago / N days ago". */
export function relTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return t('刚刚');
  if (min < 60) return t('{n} 分钟前', { n: min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return t('{n} 小时前', { n: hr });
  return t('{n} 天前', { n: Math.floor(hr / 24) });
}

/** bytes → "1.2 MB" / "340 KB" / "12 B" */
export function fmtSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '';
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export const backdrop: CSSProperties = {
  position: 'fixed', inset: 0, background: themeAlpha.shadow(0.55), zIndex: 60,
  display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
};
export const card: CSSProperties = {
  width: 420, maxWidth: '100%', maxHeight: '80vh', display: 'flex', flexDirection: 'column',
    background: theme.panel, color: theme.text, border: `0.5px solid ${theme.border}`, borderRadius: 6,
  boxShadow: `0 20px 60px ${themeAlpha.shadow(0.5)}`,
};
export const row: CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 9, background: theme.panelAlt,
    border: `0.5px solid ${theme.border}`, borderRadius: 4, padding: '7px 10px',
};
export const emptyState: CSSProperties = { padding: '24px 0', textAlign: 'center', fontSize: 12.5, color: theme.textDim };
export const iconBtn: CSSProperties = { background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', padding: 3, lineHeight: 0 };
export const ghostBtn: CSSProperties = {
  background: 'none', border: `0.5px solid ${theme.border}`, color: theme.text,
    borderRadius: 4, padding: '5px 12px', fontSize: 12.5, whiteSpace: 'nowrap',
};
export const folderBtn: CSSProperties = {
  height: 28, flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: 5,
  padding: '0 9px', border: `0.5px solid ${theme.border}`, borderRadius: 4,
  background: 'transparent', color: theme.textDim, cursor: 'pointer', fontSize: 11.5,
};
