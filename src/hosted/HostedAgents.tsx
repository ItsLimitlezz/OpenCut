import { useEffect, useState } from 'react';
import type { AgentKey, AgentKeys, CreatedAgentKey } from '../../shared/agent-keys';
import { backdrop, card, emptyState, folderBtn, iconBtn, relTime, row } from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { getLocale, useT } from '../i18n/locale';
import { theme } from '../theme';
import { AgentKeyForm } from './AgentKeyForm';
import { AgentKeySetup } from './AgentKeySetup';
import { loadAgentKeys, revokeAgentKey } from './agentKeys';
import { scopeName } from './agentKeyText';
import { useDialogKeyboard } from './dialogKeyboard';
import { NoteButton } from './notes';
import { messageOf } from './retry';

const dateOf = (at: number) => new Date(at).toLocaleDateString(getLocale(), { dateStyle: 'medium' });

function KeyRow({ entry, isBusy, onRevoke }: { entry: AgentKey; isBusy: boolean; onRevoke: () => void }) {
  const t = useT();
  const [isAsking, setAsking] = useState(false);
  const { name, scopes, project, expiresAt, lastUsedAt, owner, isOwn, isBlocked } = entry;
  const isExpired = expiresAt <= Date.now();
  const facts = [
    ...(isOwn ? [] : [owner ? `${owner.name} (${owner.login})` : t('账户已删除')]),
    project ? project.name ?? t('已无法访问的工程') : t('所有工程'),
    isExpired ? t('已于 {date} 过期', { date: dateOf(expiresAt) }) : t('有效期至 {date}', { date: dateOf(expiresAt) }),
    lastUsedAt ? t('上次使用：{time}', { time: relTime(lastUsedAt) }) : t('从未使用'),
  ];
  return (
    <div style={row}>
      <div style={{ flex: 1, minWidth: 0, opacity: isExpired || isBlocked ? 0.6 : 1 }}>
        <div style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{name}</div>
        <div style={note}>{scopes.map((scope) => scopeName(t, scope)).join(' · ')}</div>
        <div style={note}>{facts.join(' · ')}</div>
        {isBlocked && !isExpired && <div style={{ ...note, color: theme.danger }}>{t('已失效：账户被停用，或密码已更改。')}</div>}
      </div>
      <button type="button" disabled={isBusy} onClick={() => (isAsking ? onRevoke() : setAsking(true))} style={{ ...folderBtn, color: theme.danger }}>
        {isAsking ? t('确认吊销') : t('吊销')}
      </button>
    </div>
  );
}

function KeyList({ keys, isBusy, onRevoke }: { keys: readonly AgentKey[]; isBusy: boolean; onRevoke: (key: AgentKey) => void }) {
  const t = useT();
  const groups = [
    { title: t('你的密钥'), keys: keys.filter(({ isOwn }) => isOwn) },
    { title: t('其他人的密钥'), keys: keys.filter(({ isOwn }) => !isOwn) },
  ].filter((group) => group.keys.length > 0);
  if (groups.length === 0) return <div style={emptyState}>{t('还没有密钥。')}</div>;
  return groups.map((group) => (
    <section key={group.title} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <h3 style={{ margin: '4px 0 0', fontSize: 12, fontWeight: 600 }}>{group.title}</h3>
      {group.keys.map((entry) => <KeyRow key={entry.id} entry={entry} isBusy={isBusy} onRevoke={() => onRevoke(entry)} />)}
    </section>
  ));
}

/** Everybody connects their own Claude Code or another agent here. It works with their rights, and they pay for it. */
export function HostedAgents({ onClose }: { onClose: () => void }) {
  const t = useT();
  const [data, setData] = useState<AgentKeys | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setBusy] = useState(false);
  const [view, setView] = useState<'list' | 'form'>('list');
  const [created, setCreated] = useState<CreatedAgentKey | null>(null);
  // The key is shown only once, so a press beside the window must not lose it.
  const dialogRef = useDialogKeyboard(() => { if (!created) onClose(); });

  const run = async (work: () => Promise<AgentKeys>) => {
    setBusy(true);
    setError(null);
    try {
      setData(await work());
    } catch (reason) {
      setError(messageOf(reason));
    }
    setBusy(false);
  };
  useEffect(() => { void run(loadAgentKeys); }, []);
  const isLoaded = data !== null;
  // What had the focus is gone with the page before.
  useEffect(() => {
    if (isLoaded) dialogRef.current?.querySelector<HTMLElement>('[data-first] :is(button, input)')?.focus();
  }, [view, created, isLoaded, dialogRef]);

  const title = t('连接你自己的 Claude Code');
  const back = () => { setCreated(null); setView('list'); void run(loadAgentKeys); };
  return (
    <div onClick={() => { if (!created) onClose(); }} style={backdrop}>
      <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, width: 560, maxHeight: '88vh', outline: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
          <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="plug" size={17} /></span>
          <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{title}</span>
          {!created && <button type="button" onClick={onClose} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>}
        </div>
        <div style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
          {created && <AgentKeySetup created={created} onDone={back} />}
          {!created && view === 'form' && data && <AgentKeyForm data={data} onCancel={() => setView('list')} onCreated={setCreated} />}
          {!created && view === 'list' && (
            <>
              <p style={text}>{t('让你电脑上的 Claude Code 或其他 Agent 在这里剪辑你的工程。你在自己的电脑上登录自己的 Claude 账户，用量由你的账户承担。此服务器不会要求也不会保存你的 Claude 登录信息。')}</p>
              <p style={text}>{t('每个程序需要一个密钥。密钥的权限绝不会超过你自己的权限。请在安装了该程序的电脑上打开此页面，这样就可以直接复制命令。')}</p>
              {error && <p role="alert" style={{ ...text, color: theme.danger }}>{error}</p>}
              {!data && !error && <div style={emptyState}>{t('加载中…')}</div>}
              {data && <KeyList keys={data.keys} isBusy={isBusy} onRevoke={(key) => void run(() => revokeAgentKey(key.id))} />}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {!data && error && <NoteButton disabled={isBusy} onClick={() => void run(loadAgentKeys)}>{t('重试')}</NoteButton>}
                {data && <span data-first><NoteButton isMain onClick={() => setView('form')}>{t('新建密钥')}</NoteButton></span>}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const text: React.CSSProperties = { margin: 0, fontSize: 12.5, lineHeight: 1.5, color: theme.textDim };
const note: React.CSSProperties = { fontSize: 11.5, lineHeight: 1.5, color: theme.textDim, overflowWrap: 'anywhere' };
