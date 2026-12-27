import { useId, useState, type FormEvent } from 'react';
import {
  ADMIN_KEY_SCOPES, AGENT_KEY_SCOPES, type AgentKeys, type AgentKeyScope, type CreatedAgentKey, DEFAULT_KEY_DAYS, DEFAULT_KEY_SCOPES, KEY_DAYS,
} from '../../shared/agent-keys';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { createAgentKey } from './agentKeys';
import { scopeName, scopeNote, scopeWarning } from './agentKeyText';
import { NoteButton } from './notes';
import { OperationError } from './headlessClient';
import { messageOf } from './retry';

/** One of a few, for a mouse, a finger, the keyboard and a controller. */
export function Choices<Value extends string | number>({ label, values, chosen, nameOf, onChoose }: {
  label: string; values: readonly Value[]; chosen: Value; nameOf: (value: Value) => string; onChoose: (value: Value) => void;
}) {
  return (
    <div role="group" aria-label={label} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {values.map((value) => (
        <button key={value} type="button" aria-pressed={value === chosen} onClick={() => onChoose(value)}
          style={{ ...choice, ...(value === chosen ? { border: `1px solid ${theme.accent}`, color: theme.text } : {}) }}>
          {nameOf(value)}
        </button>
      ))}
    </div>
  );
}

function errorText(t: ReturnType<typeof useT>, error: unknown): string {
  const code = error instanceof OperationError ? error.code : '';
  if (code === 'wrong_password') return t('密码错误。');
  if (code === 'too_many_attempts') return t('密码错误次数过多。请在 15 分钟后重试。');
  if (code === 'conflict') return t('你的密钥数量已达上限。请先吊销一个不再需要的密钥。');
  return messageOf(error);
}

/** A new key. What it may do is chosen in plain words, and the safe rights are chosen already. */
export function AgentKeyForm({ data, onCancel, onCreated }: { data: AgentKeys; onCancel: () => void; onCreated: (created: CreatedAgentKey) => void }) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<readonly AgentKeyScope[]>(DEFAULT_KEY_SCOPES);
  const [projectId, setProjectId] = useState('');
  const [days, setDays] = useState<number>(DEFAULT_KEY_DAYS);
  const [password, setPassword] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const offered = AGENT_KEY_SCOPES.filter((scope) => data.isAdmin || !ADMIN_KEY_SCOPES.includes(scope));
  // A key for one project cannot make others.
  const wanted = scopes.filter((scope) => scope !== 'create' || !projectId);
  const isRisky = wanted.some((scope) => scopeWarning(t, scope, data.isAdmin) !== undefined);
  const canCreate = name.trim() !== '' && password !== '' && (!isRisky || accepted) && !isBusy;
  const toggle = (scope: AgentKeyScope) => {
    setAccepted(false);
    setScopes(scopes.includes(scope) ? scopes.filter((other) => other !== scope) : AGENT_KEY_SCOPES.filter((other) => other === scope || scopes.includes(other)));
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await createAgentKey({ name: name.trim(), scopes: wanted, days, password, ...(projectId ? { projectId } : {}) }));
    } catch (reason) {
      setError(errorText(t, reason));
      setPassword('');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(event) => void create(event)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div data-first style={field}>
        <label htmlFor={`${id}-name`} style={label}>{t('名称')}</label>
        <input id={`${id}-name`} aria-label={t('名称')} value={name} maxLength={80} autoComplete="off" placeholder={t('例如：我的笔记本电脑')} onChange={(event) => setName(event.target.value)} style={input} />
      </div>
      <fieldset style={{ ...field, border: 0, margin: 0, padding: 0 }}>
        <legend style={{ ...label, padding: 0, marginBottom: 6 }}>{t('它可以做什么')}</legend>
        {offered.map((scope) => {
          const isOn = wanted.includes(scope);
          const warning = isOn && scopeWarning(t, scope, data.isAdmin);
          return (
            <label key={scope} style={check}>
              <input type="checkbox" aria-label={scopeName(t, scope)} checked={isOn} disabled={scope === 'read' || (scope === 'create' && projectId !== '')} onChange={() => toggle(scope)} style={box} />
              <span>
                <span style={{ color: theme.text }}>{scopeName(t, scope)}</span>
                <span style={{ display: 'block', fontSize: 11.5, color: theme.textDim }}>{scopeNote(t, scope)}</span>
                {warning && <span role="alert" style={{ display: 'block', fontSize: 11.5, color: theme.danger }}>{warning}</span>}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div style={field}>
        <label htmlFor={`${id}-project`} style={label}>{t('可以使用的工程')}</label>
        <select id={`${id}-project`} value={projectId} onChange={(event) => setProjectId(event.target.value)} style={input}>
          <option value="">{t('我的所有工程，包括以后的')}</option>
          {data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
      </div>
      <div style={field}>
        <span style={label}>{t('有效期')}</span>
        <Choices label={t('有效期')} values={KEY_DAYS} chosen={days} nameOf={(n) => t('{n} 天', { n })} onChoose={setDays} />
      </div>
      <div style={field}>
        <label htmlFor={`${id}-password`} style={label}>{t('你在此服务器上的密码')}</label>
        <input id={`${id}-password`} type="password" aria-label={t('你在此服务器上的密码')} value={password} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} style={input} />
        <span style={{ fontSize: 11.5, color: theme.textDim }}>{t('用于确认是你本人，而不是在浏览器中运行的程序。')}</span>
      </div>
      {isRisky && (
        <label style={check}>
          <input type="checkbox" checked={accepted} onChange={() => setAccepted(!accepted)} style={box} />
          <span style={{ color: theme.text }}>{t('我已了解上面的警告，仍要授予这些权限。')}</span>
        </label>
      )}
      {error && <p role="alert" style={{ margin: 0, fontSize: 12.5, color: theme.danger }}>{error}</p>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <NoteButton disabled={isBusy} onClick={onCancel}>{t('取消')}</NoteButton>
        <button type="submit" disabled={!canCreate} style={{ ...submit, ...(canCreate ? {} : { opacity: 0.5, cursor: 'default' }) }}>{isBusy ? t('正在创建…') : t('创建密钥')}</button>
      </div>
    </form>
  );
}

const field: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 };
const label: React.CSSProperties = { fontSize: 12.5, fontWeight: 600, color: theme.text };
const input: React.CSSProperties = {
  width: '100%', minHeight: 34, boxSizing: 'border-box', padding: '6px 9px', font: 'inherit', fontSize: 13, borderRadius: 4,
  background: theme.bg, color: theme.text, border: `0.5px solid ${theme.borderLight}`,
};
const check: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 9, fontSize: 12.5, lineHeight: 1.45, cursor: 'pointer', padding: '3px 0' };
const box: React.CSSProperties = { flex: 'none', width: 16, height: 16, margin: '1px 0 0', accentColor: theme.accent };
const choice: React.CSSProperties = {
  font: 'inherit', fontSize: 12.5, padding: '6px 12px', borderRadius: 4, cursor: 'pointer',
  background: theme.panelAlt, color: theme.textDim, border: `1px solid ${theme.border}`,
};
const submit: React.CSSProperties = {
  flexShrink: 0, padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`, cursor: 'pointer',
  background: theme.accent, color: theme.onAccent, fontSize: 12.5, whiteSpace: 'nowrap',
};
