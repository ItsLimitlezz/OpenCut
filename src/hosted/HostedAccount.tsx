import { useEffect, useState } from 'react';
import { getUiMode } from '../handheld/uiMode';
import { useT } from '../i18n/locale';
import { theme, themeAlpha } from '../theme';
import type { HostedPage } from '../../shared/hosted-editor';
import { backToApp } from './appWindow';
import { useDialogKeyboard } from './dialogKeyboard';
import { HostedUpdate } from './HostedUpdate';
import { logOut } from './leaving';
import { PageScaleSelect } from './PageScaleSelect';
import { loadUpdate, useServerUpdate } from './serverUpdate';

/** Who is logged in, and the way out. Takes the place of the round picture at the end of the top bar. */
export function HostedAccount({ user }: { user: HostedPage['user'] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [updating, setUpdating] = useState(false);
  const isNewer = Boolean(useServerUpdate().status?.latest);
  useEffect(() => { if (user.isAdmin) void loadUpdate(); }, [user.isAdmin]);
  const close = () => setOpen(false);
  const menuRef = useDialogKeyboard(close, open);
  const leave = async () => {
    setLeaving(true);
    await logOut();
    setLeaving(false);
  };
  return (
    <div style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <button type="button" className="cc-hosted-avatar cc-tip cc-tip-r" data-tip={t('账户')} aria-label={t('账户')}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((value) => !value)} style={avatar}>
        {(user.name || user.login).trim().slice(0, 1).toUpperCase()}
        {isNewer && <span style={mark} />}
      </button>
      {open && (
        <>
          <div onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 120 }} />
          <div ref={menuRef} className="cc-hosted-touch" role="dialog" aria-label={t('账户')} tabIndex={-1} style={menu}>
            <strong style={line}>{user.name || user.login}</strong>
            <span style={{ ...line, color: theme.textDim }}>
              {user.login}{user.isAdmin ? ` · ${t('管理员')}` : ''}
            </span>
            {user.isAdmin && <button type="button" onClick={() => { close(); setUpdating(true); }} style={isNewer ? { ...menuButton, borderColor: theme.accent } : menuButton}>{isNewer ? t('更新服务器 · 有新版本') : t('更新服务器')}</button>}
            {getUiMode() === 'desktop' && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, whiteSpace: 'nowrap' }}>{t('界面缩放')} <PageScaleSelect /></label>
            )}
            {backToApp && <button type="button" onClick={backToApp} style={menuButton}>{t('返回应用')}</button>}
            <button type="button" disabled={leaving} onClick={() => void leave()} style={menuButton}>{leaving ? t('正在保存…') : t('退出登录')}</button>
          </div>
        </>
      )}
      {updating && <HostedUpdate onClose={() => setUpdating(false)} />}
    </div>
  );
}

const avatar: React.CSSProperties = {
  position: 'relative', width: 24, height: 24, marginLeft: 4, padding: 0, borderRadius: '50%', cursor: 'pointer',
  display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 600,
  background: theme.panelAlt, color: theme.text, border: `0.5px solid ${theme.borderLight}`,
};
const mark: React.CSSProperties = {
  position: 'absolute', top: -2, right: -2, width: 8, height: 8, borderRadius: '50%', background: theme.accent,
};
const menu: React.CSSProperties = {
  outline: 'none', position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 121, width: 200, padding: 12,
  display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: theme.text,
  background: theme.panelAlt, border: `0.5px solid ${theme.borderLight}`, borderRadius: 4,
  boxShadow: `0 12px 36px ${themeAlpha.shadow(0.45)}`,
};
const line: React.CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const menuButton: React.CSSProperties = {
  font: 'inherit', width: '100%', minHeight: 30, marginTop: 6, cursor: 'pointer', color: theme.text,
  background: theme.panel, border: `0.5px solid ${theme.border}`, borderRadius: 4,
};
