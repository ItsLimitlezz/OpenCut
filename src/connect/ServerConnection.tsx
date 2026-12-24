import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { backdrop, card } from '../components/exportHistoryView';
import { useDialogKeyboard } from '../hosted/dialogKeyboard';
import { useT } from '../i18n/locale';
import { bindAction } from '../shortcuts/actionRegistry';
import { theme } from '../theme';
import type { ServerProblem, UnknownCertificate } from '../../shared/server-connection';

const ADDRESS_KEY = 'cc.serverAddress';

const PROBLEMS: Record<ServerProblem, string> = {
  'bad-address': '应用无法打开这个地址。地址需要使用 https，例如 https://192.168.1.20。',
  unreachable: '服务器没有响应。请检查地址、服务器是否已开机，以及此设备是否在同一网络中。',
  'not-openchatcut': '这个地址上没有 OpenChatCut 服务器。请使用服务器设置中的完整地址。',
  'bad-certificate': '服务器的证书已过期，或属于另一个地址。请使用服务器设置中的地址，并检查此设备的时间。',
  'needs-restart': '已记住新证书。请关闭应用并重新打开，然后再次连接。',
  stopped: '服务器的窗口已停止运行。',
};

type Step =
  | { readonly kind: 'address'; readonly problem?: ServerProblem }
  | { readonly kind: 'connecting' }
  | { readonly kind: 'certificate'; readonly certificate: UnknownCertificate };

/** "Connect to a server" on the project list, and what the app says when the window of a server had to close. */
export function ServerConnection() {
  const [step, setStep] = useState<Step | null>(null);
  const [address, setAddress] = useState('');
  const attempt = useRef(0);
  useEffect(() => bindAction('connect-to-server', () => {
    setAddress(localStorage.getItem(ADDRESS_KEY) ?? '');
    setStep({ kind: 'address' });
  }), []);
  useEffect(() => window.openChatCutDesktop!.subscribeLostServer(({ origin, state }) => {
    setAddress(origin);
    setStep({ kind: 'address', problem: state });
  }), []);
  const connect = async (acceptedFingerprint?: string) => {
    setStep({ kind: 'connecting' });
    const number = attempt.current += 1;
    const answer = await window.openChatCutDesktop!.connectToServer(address, acceptedFingerprint);
    if (number !== attempt.current) return; // Given up in the meantime.
    if (answer.state === 'opened') {
      localStorage.setItem(ADDRESS_KEY, answer.origin);
      setStep(null);
    } else if (answer.state === 'unknown-certificate') setStep({ kind: 'certificate', certificate: answer });
    else setStep({ kind: 'address', problem: answer.state });
  };
  const close = () => {
    attempt.current += 1;
    void window.openChatCutDesktop!.giveUpServer();
    setStep(null);
  };
  return step && <ConnectDialog step={step} address={address} onAddress={setAddress} onConnect={(accepted) => void connect(accepted)} onClose={close} />;
}

function ConnectDialog({ step, address, onAddress, onConnect, onClose }: {
  step: Step;
  address: string;
  onAddress: (address: string) => void;
  onConnect: (acceptedFingerprint?: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const dialogRef = useDialogKeyboard(onClose);
  const field = useRef<HTMLInputElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  // An address from last time only has to be confirmed. The way back comes first when there is something to compare.
  useEffect(() => {
    const target = step.kind === 'address' && !field.current?.value ? field.current : first.current;
    target?.focus();
  }, [step.kind]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onConnect(step.kind === 'certificate' ? step.certificate.fingerprint : undefined);
  };
  return (
    // At the top, because the on-screen keyboard takes the lower half.
    <div className="cc-connect" style={{ ...backdrop, alignItems: 'flex-start', paddingTop: '5vh' }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('连接到服务器')} tabIndex={-1} style={{ ...card, width: 520, maxHeight: 'calc(80vh / var(--hh-scale, 1))', outline: 'none' }}>
        <form onSubmit={submit} style={body}>
          <strong style={{ fontSize: 15 }}>{t('连接到服务器')}</strong>
          {step.kind === 'connecting' && <p role="status" style={text}>{t('正在连接…')}</p>}
          {step.kind === 'address' && (
            <>
              {step.problem && <p role="alert" style={{ ...text, color: theme.danger }}>{t(PROBLEMS[step.problem])}</p>}
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5 }}>
                {t('服务器地址')}
                <input ref={field} value={address} onChange={(event) => onAddress(event.target.value)} placeholder="192.168.1.20"
                  autoCapitalize="none" autoComplete="off" spellCheck={false} style={input} />
              </label>
              <p style={{ ...text, color: theme.textDim }}>{t('例如 192.168.1.20 或 edit.example.com。此设备上的工程不会改变。')}</p>
            </>
          )}
          {step.kind === 'certificate' && <Certificate {...step.certificate} />}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
            <button ref={step.kind === 'address' ? undefined : first} type="button" onClick={onClose} style={button}>{t('返回')}</button>
            {step.kind !== 'connecting' && (
              <button ref={step.kind === 'address' ? first : undefined} type="submit" disabled={!address.trim()} style={{ ...button, ...primary }}>
                {t(step.kind === 'certificate' ? '信任此服务器' : step.problem ? '重试' : '连接')}
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}

function Certificate({ host, fingerprint, isChanged }: UnknownCertificate) {
  const t = useT();
  return (
    <>
      {isChanged
        ? <p role="alert" style={{ ...text, color: theme.danger }}>{t('警告：{host} 的证书与上次不同。如果你没有重新安装服务器，可能有人冒充它。', { host })}</p>
        : <p style={text}>{t('此设备还不认识 {host}。请先确认它确实是你的服务器。', { host })}</p>}
      <p style={text}>{t('在服务器的 OpenChatCut 文件夹中运行此命令：')}</p>
      <code style={code}>./docker/web-fingerprint.sh</code>
      <p style={text}>{t('它显示的内容必须与这里完全相同：')}</p>
      <code style={{ ...code, width: '24ch', wordBreak: 'break-all' }}>{fingerprint}</code>
      <p style={text}>{t('如果不同，请不要继续。')}</p>
    </>
  );
}

const body: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12, padding: 18, overflowY: 'auto' };
const text: CSSProperties = { margin: 0, fontSize: 12.5, lineHeight: 1.5 };
const input: CSSProperties = {
  height: 34, padding: '0 10px', font: 'inherit', fontSize: 14, color: theme.text, background: theme.bg,
  border: `0.5px solid ${theme.border}`, borderRadius: 4,
};
const code: CSSProperties = {
  boxSizing: 'content-box', alignSelf: 'flex-start', padding: '8px 10px', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 13, lineHeight: 1.5,
  userSelect: 'text', background: theme.bg, borderRadius: 4,
};
const button: CSSProperties = {
  height: 32, padding: '0 14px', font: 'inherit', fontSize: 12.5, cursor: 'pointer', color: theme.text,
  background: theme.panelAlt, border: `0.5px solid ${theme.border}`, borderRadius: 4,
};
const primary: CSSProperties = { color: theme.onAccent, background: theme.accent, borderColor: theme.accent };
