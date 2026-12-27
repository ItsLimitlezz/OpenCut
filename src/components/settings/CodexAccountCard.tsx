import type { ReactNode } from 'react';
import type {
  CodexAgentStatus, CodexLoginStartResponse,
} from '../../../shared/codex-agent';
import { useT } from '../../i18n/locale';
import { tMessage } from '../../i18n/message';
import { theme } from '../../theme';
import { ValueRow } from './ValueRow';
import {
  safeHttpsUrl, type CodexSettingsController,
} from './useCodexSettings';

type AccountState = 'loading' | 'installing' | 'missing' | 'signed-out' | 'pending' | 'signed-in' | 'api-key' | 'error';

function accountState(controller: CodexSettingsController): AccountState {
  const { status } = controller;
  if (controller.loading && !status) return 'loading';
  if (!status) return 'error';
  if (status.serverInstall?.running) return 'installing';
  if (!status.installed) return 'missing';
  if (status.loginPending || controller.login) return 'pending';
  if (status.account?.type === 'apiKey') return 'api-key';
  if (status.account) return 'signed-in';
  if (status.error || controller.error) return 'error';
  return 'signed-out';
}

export function CodexAccountCard({ controller }: {
  controller: CodexSettingsController;
}) {
  const t = useT();
  const state = accountState(controller);
  return (
    <section style={card} aria-live="polite">
      <StatusSummary state={state} controller={controller} />
      {state === 'pending' && <LoginDetails login={controller.login} />}
      <ActionRow state={state} controller={controller}
        onLoadModels={() => { void controller.discoverModels(); }} />
      {state !== 'error' && (controller.error ?? controller.status?.error) && (
        <div role="alert" style={errorText}>{tMessage(controller.error ?? controller.status?.error ?? '')}</div>
      )}
      {state !== 'installing' && controller.status?.serverInstall?.error && (
        <div role="alert" style={errorText}>{t('安装失败：{message}', { message: controller.status.serverInstall.error })}</div>
      )}
      {state === 'signed-in' && controller.modelError && <div role="alert" style={errorText}>{controller.modelError}</div>}
    </section>
  );
}

function StatusSummary({ state, controller }: {
  state: AccountState; controller: CodexSettingsController;
}) {
  const t = useT();
  const status = controller.status;
  const onServer = status?.serverInstall !== undefined;
  const signedInDetail = onServer ? t('此服务器的所有管理员都使用这个 ChatGPT 账号。') : t('凭据与续期均由 Codex CLI 管理。');
  const copy: Record<AccountState, readonly [string, string]> = {
    loading: [t('正在检查 Codex CLI…'), t('正在读取本机 Codex 运行时状态。')],
    installing: [t('正在服务器上安装 Codex…'), t('约需一分钟。你可以关闭此窗口，安装会继续。')],
    missing: onServer
      ? [t('服务器上还没有 Codex'), t('服务器会从 npm 下载 OpenAI 的官方版本，安装后约 420 MB。之后用你自己的 ChatGPT 账号登录。')]
      : [t('未检测到 Codex CLI'), t('请先安装 OpenAI Codex CLI，然后刷新状态。')],
    'signed-out': [t('尚未登录 ChatGPT'), onServer
      ? t('点击“使用设备代码”，在任意设备上打开显示的网址，登录并输入代码。需要先在 ChatGPT 的安全设置中允许设备代码。')
      : t('通过 Codex 官方登录流程连接 ChatGPT 订阅。')],
    pending: [t('等待 ChatGPT 授权'), t('请在登录页面完成授权，完成后会自动刷新。')],
    'signed-in': [t('已登录 ChatGPT'), signedInDetail],
    'api-key': [
      t('Codex CLI 正在使用 API Key'),
      t('此页面仅启用 ChatGPT 订阅；API Key 请使用 OpenAI 厂商页。'),
    ],
    error: [t('Codex 暂时不可用'), controller.error ?? status?.error ?? t('请刷新后重试。')],
  };
  const [title, detail] = copy[state];
  const tone = state === 'signed-in' ? theme.success
    : state === 'pending' || state === 'api-key' ? theme.gold
      : state === 'error' || state === 'missing' ? theme.danger : theme.borderLight;
  return (
    <div style={summaryRow}>
      <span aria-hidden style={{ ...statusDot, background: tone }} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={summaryTitle}>{title}</div>
        <div style={summaryDetail}>{detail}</div>
        {(state === 'signed-in' || state === 'api-key') && status?.account && <AccountMetadata status={status} />}
      </div>
      {status?.installed && status.version && <span style={versionTag}>{t('Codex CLI {version}', { version: status.version })}</span>}
    </div>
  );
}

function AccountMetadata({ status }: { status: CodexAgentStatus }) {
  const t = useT();
  const account = status.account;
  if (!account) return null;
  return (
    <div style={metadata}>
      {account.email && <span title={account.email}>{account.email}</span>}
      {account.planType && <span>{t('套餐：{plan}', { plan: account.planType })}</span>}
    </div>
  );
}

function LoginDetails({ login }: { login: CodexLoginStartResponse | null }) {
  const t = useT();
  if (!login) return <div style={pendingNote}>{t('请在先前打开的 Codex 登录窗口中完成授权。')}</div>;
  if (login.type === 'chatgpt') {
    const authUrl = safeHttpsUrl(login.authUrl);
    return authUrl
      ? <ValueRow label={t('登录地址')} value={authUrl} href={authUrl} />
      : <div role="alert" style={errorText}>{t('Codex 返回了无效的登录地址。')}</div>;
  }
  const verificationUrl = safeHttpsUrl(login.verificationUrl);
  if (!verificationUrl) {
    return <div role="alert" style={errorText}>{t('Codex 返回了无效的验证地址。')}</div>;
  }
  return (
    <div style={loginDetails}>
      <ValueRow label={t('验证地址')} value={verificationUrl} href={verificationUrl} />
      <ValueRow label={t('设备代码')} value={login.userCode} kind="code" />
    </div>
  );
}

function ActionRow({ state, controller, onLoadModels }: {
  state: AccountState; controller: CodexSettingsController; onLoadModels: () => void;
}) {
  const t = useT();
  const busy = controller.loginBusy || controller.logoutBusy || controller.loading || controller.modelBusy;
  const { status } = controller;
  const onServer = status?.serverInstall !== undefined;
  const installButton = onServer && (
    <ActionButton primary={state === 'missing'} disabled={busy} onClick={() => { void controller.install(); }}>
      {status.installed ? t('更新 Codex') : t('安装 Codex')}
    </ActionButton>
  );
  if (state === 'installing') return null;
  if (state === 'loading' || state === 'missing' || state === 'error') {
    return (
      <div style={actions}>
        {installButton}
        <ActionButton disabled={busy} onClick={() => { void controller.refresh(); }}>{controller.loading ? t('刷新中…') : t('刷新状态')}</ActionButton>
      </div>
    );
  }
  if (state === 'signed-in') {
    return (
      <div style={actions}>
        <ActionButton primary disabled={busy} onClick={onLoadModels}>{controller.modelBusy ? t('读取中…') : t('读取模型')}</ActionButton>
        <ActionButton disabled={busy} onClick={() => { void controller.refresh(); }}>{controller.loading ? t('刷新中…') : t('刷新状态')}</ActionButton>
        {installButton}
        <ActionButton danger disabled={busy} onClick={() => { void controller.logout(); }}>{controller.logoutBusy ? t('正在退出…') : t('退出登录')}</ActionButton>
      </div>
    );
  }
  if (state === 'api-key') {
    return (
      <div style={actions}>
        <ActionButton disabled={busy} onClick={() => { void controller.refresh(); }}>{controller.loading ? t('刷新中…') : t('刷新状态')}</ActionButton>
        {installButton}
        <ActionButton danger disabled={busy} onClick={() => { void controller.logout(); }}>{controller.logoutBusy ? t('正在退出…') : t('退出登录')}</ActionButton>
      </div>
    );
  }
  if (state === 'pending') {
    return (
      <div style={actions}>
        <ActionButton danger disabled={busy} onClick={() => { void controller.cancelLogin(); }}>{t('取消登录')}</ActionButton>
        <ActionButton disabled={busy} onClick={() => { void controller.refresh(); }}>{controller.loading ? t('刷新中…') : t('刷新状态')}</ActionButton>
      </div>
    );
  }
  return (
    <div style={actions}>
      {/* It ends at a localhost address of the computer that Codex runs on. */}
      {!onServer && <ActionButton primary disabled={busy} onClick={() => { void controller.startLogin('chatgpt'); }}>{controller.loginBusy ? t('正在启动…') : t('浏览器登录')}</ActionButton>}
      <ActionButton primary={onServer} disabled={busy} onClick={() => { void controller.startLogin('chatgptDeviceCode'); }}>{onServer && controller.loginBusy ? t('正在启动…') : t('使用设备代码')}</ActionButton>
      <ActionButton disabled={busy} onClick={() => { void controller.refresh(); }}>{controller.loading ? t('刷新中…') : t('刷新状态')}</ActionButton>
      {installButton}
    </div>
  );
}

function ActionButton({ children, onClick, disabled = false, primary = false, danger = false }: {
  children: ReactNode; onClick: () => void; disabled?: boolean; primary?: boolean; danger?: boolean;
}) {
  const color = danger ? theme.danger : primary ? theme.onAccent : theme.text;
  const background = primary ? theme.accent : 'transparent';
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      style={{ ...button, color, background, opacity: disabled ? 0.5 : 1, cursor: disabled ? 'default' : 'pointer' }}>
      {children}
    </button>
  );
}

const card: React.CSSProperties = {
  display: 'flex', flexDirection: 'column', gap: 10, padding: '11px 13px',
  background: theme.bg, border: `0.5px solid ${theme.border}`, borderRadius: 4,
};
const summaryRow: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 9 };
const statusDot: React.CSSProperties = { width: 8, height: 8, marginTop: 4, borderRadius: '50%', flex: '0 0 auto' };
const summaryTitle: React.CSSProperties = { color: theme.text, fontSize: 12, fontWeight: 600, lineHeight: 1.35 };
const summaryDetail: React.CSSProperties = { marginTop: 2, color: theme.textDim, fontSize: 10.5, lineHeight: 1.45 };
const versionTag: React.CSSProperties = {
  flex: '0 0 auto', padding: '1px 5px', border: `0.5px solid ${theme.border}`,
  borderRadius: 4, color: theme.textDim, fontSize: 9.5,
};
const metadata: React.CSSProperties = {
  display: 'flex', flexWrap: 'wrap', gap: '2px 9px', marginTop: 5, color: theme.textMuted,
  fontSize: 10.5, lineHeight: 1.35, overflowWrap: 'anywhere',
};
const pendingNote: React.CSSProperties = { color: theme.textDim, fontSize: 10.5, lineHeight: 1.45 };
const loginDetails: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 };
const actions: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 };
const button: React.CSSProperties = {
  minHeight: 28, padding: '4px 9px', border: `0.5px solid ${theme.border}`, borderRadius: 4,
  font: 'inherit', fontSize: 10.5, fontWeight: 500,
};
const errorText: React.CSSProperties = {
  paddingTop: 7, borderTop: `0.5px solid ${theme.border}`, color: theme.danger,
  fontSize: 10.5, lineHeight: 1.45,
};
