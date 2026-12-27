// The first step on a new server. Until somebody has done it, the chat cannot answer, and a list of all that
// is not set up yet would hide the one thing that has to come first.
import { Suspense, useState, useSyncExternalStore } from 'react';
import { getAgentModelSnapshot, subscribeAgentModels } from '../agent/model-selection';
import { SettingsDialog } from '../components/dashboard/dashboardDialogs';
import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { mayUseProviders, onOwnMachine } from './availability';
import { NoteButton } from './notes';

/** Each opens its own page of the settings. */
const WAYS = [
  { page: 'llm/claude-code', label: '使用 Claude 订阅' },
  { page: 'llm/codex', label: '使用 ChatGPT 订阅' },
  { page: 'llm/anthropic', label: '输入 API Key' },
] as const;

/** Whether this person can and has to connect the chat of a server. Not before the models are known. */
export function useNeedsAgent(): boolean {
  const { loaded, choices } = useSyncExternalStore(subscribeAgentModels, getAgentModelSnapshot, getAgentModelSnapshot);
  return !onOwnMachine() && mayUseProviders() && loaded && choices.length === 0;
}

export function ConnectAgentCard({ onOpen }: { onOpen: (page: string) => void }) {
  const t = useT();
  return (
    <section role="status" className="cc-hosted-connect cc-hosted-touch">
      <span style={{ color: theme.magenta }}><Icon name="sparkles" size={18} /></span>
      <span>
        <strong>{t('连接 AI，开始使用聊天')}</strong>
        <small>{t('任选一种即可。连接后，此服务器的所有管理员都能使用聊天。')}</small>
      </span>
      <span>
        {WAYS.map(({ page, label }) => <NoteButton key={page} onClick={() => onOpen(page)}>{t(label)}</NoteButton>)}
      </span>
    </section>
  );
}

/** For the list of projects. The settings stay open when the card goes, because a model just became available. */
export function ConnectAgent() {
  const isNeeded = useNeedsAgent();
  const [page, setPage] = useState<string>();
  return (
    <>
      {isNeeded && <ConnectAgentCard onOpen={setPage} />}
      {page && (
        <Suspense fallback={null}><SettingsDialog initialVendor={page} onClose={() => setPage(undefined)} /></Suspense>
      )}
    </>
  );
}
