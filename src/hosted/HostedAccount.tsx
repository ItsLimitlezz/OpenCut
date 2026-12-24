import { useState, type FormEvent } from 'react';
import { useT } from '../i18n/locale';
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
import { theme, themeAlpha } from '../theme';
import type { HostedPage } from '../../shared/hosted-editor';
import { backToApp } from './appWindow';
import { useDialogKeyboard } from './dialogKeyboard';

const SAVE_WAIT_MS = 5000;

/** Who is logged in, and the way out. Takes the place of the round picture at the end of the top bar. */
export function HostedAccount({ user }: { user: HostedPage['user'] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const close = () => setOpen(false);
  const menuRef = useDialogKeyboard(close, open);
  const logOut = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setLeaving(true);
    // Without a connection the browser keeps the changes, and asks before it leaves this page.
    await Promise.race([
      flushBeforeStorageRelocation().catch(() => undefined),
      new Promise((resolve) => { setTimeout(resolve, SAVE_WAIT_MS); }),
    ]);
    form.submit();
    setLeaving(false);
  };
  return (
    <div style={{ position: 'relative', display: 'inline-flex', flexShrink: 0 }}>
      <button type="button" className="cc-hosted-avatar cc-tip cc-tip-r" data-tip={t('账户')} aria-label={t('账户')}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((value) => !value)} style={avatar}>
        {(user.name || user.login).trim().slice(0, 1).toUpperCase()}
      </button>
      {open && (
        <>
          <div onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 120 }} />
          <div ref={menuRef} className="cc-hosted-touch" role="dialog" aria-label={t('账户')} tabIndex={-1} style={menu}>
            <strong style={line}>{user.name || user.login}</strong>
            <span style={{ ...line, color: theme.textDim }}>
              {user.login}{user.isAdmin ? ` · ${t('管理员')}` : ''}
            </span>
            {backToApp && <button type="button" onClick={() => void backToApp!()} style={menuButton}>{t('返回应用')}</button>}
            <form method="post" action="/logout" onSubmit={(event) => void logOut(event)}>
              <button type="submit" disabled={leaving} style={menuButton}>{leaving ? t('正在保存…') : t('退出登录')}</button>
            </form>
          </div>
        </>
      )}
    </div>
  );
}

const avatar: React.CSSProperties = {
  width: 24, height: 24, marginLeft: 4, padding: 0, borderRadius: '50%', cursor: 'pointer',
  display: 'grid', placeItems: 'center', fontSize: 11, fontWeight: 600,
  background: theme.panelAlt, color: theme.text, border: `0.5px solid ${theme.borderLight}`,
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
