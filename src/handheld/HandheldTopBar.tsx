import { Icon } from '../components/icons';
import type { ChatStatus } from '../components/chat/chatPanelController';
import type { EditorWorkspaceViewProps } from '../editor/EditorWorkspaceView';
import { useSessionState } from '../hosted/useHostedProjectSession';
import { useT } from '../i18n/locale';
import { invokeAction } from '../shortcuts/actionRegistry';
import { promptDialog } from './dialogs/dialogs';
import { SHEET_TABS, type SheetId } from './sheets/sheets';

interface HandheldTopBarProps {
  bar: EditorWorkspaceViewProps['topBar'];
  sheet: SheetId | null;
  /** Nothing to play yet: the controller starts on the media panel instead. */
  empty: boolean;
  chatStatus: ChatStatus;
  onToggleSheet: (sheet: SheetId) => void;
}

const CHAT_STATUS_LABEL: Record<ChatStatus, string | null> = {
  idle: null, running: 'Agent 正在工作', review: 'Agent 在等你确认',
};

/** Ask for a new project name; used by the title and by the menu. */
export async function renameProject(text: string, name: string, onRename?: (name: string) => void): Promise<void> {
  const next = (await promptDialog(text, name))?.trim();
  if (next && next !== name) onRename?.(next);
}

export function HandheldTopBar({ bar, sheet, empty, chatStatus, onToggleSheet }: HandheldTopBarProps) {
  const t = useT();
  const statusLabel = CHAT_STATUS_LABEL[chatStatus];
  const exporting = !!bar.exporting;
  const { canEdit, isViewer } = useSessionState();
  return (
    <header className="hh-topbar">
      <button type="button" className="hh-icon-button" aria-label={t('返回工程列表')} onClick={bar.onHome}><Icon name="home" size={20} /></button>
      <button type="button" className="hh-title" title={bar.projectName} disabled={isViewer} aria-label={`${t('重命名工程')}: ${bar.projectName}`}
        onClick={() => { void renameProject(t('重命名工程'), bar.projectName, bar.onRename); }}>
        <span>{bar.projectName}</span>
      </button>
      <button type="button" className="hh-icon-button" aria-label={t('撤销')} disabled={!bar.canUndo || !canEdit} onClick={() => invokeAction('undo', undefined, 'toolbar')}><Icon name="undo" size={20} /></button>
      <button type="button" className="hh-icon-button" aria-label={t('重做')} disabled={!bar.canRedo || !canEdit} onClick={() => invokeAction('redo', undefined, 'toolbar')}><Icon name="redo" size={20} /></button>
      {/* ChatPanel looks this up once and puts the agent's change log in it. */}
      <span id="cc-agent-change-log-slot" style={{ display: 'contents' }} />
      <nav className="hh-tabs" aria-label={t('面板')}>
        {SHEET_TABS.map((tab) => {
          const badge = tab.id === 'agent' ? statusLabel : null;
          return (
            <button key={tab.id} type="button" className="hh-tab" aria-pressed={sheet === tab.id} data-hh-tab={tab.id}
              data-hh-autofocus={(empty && tab.id === 'media') || undefined}
              aria-label={badge ? `${t(tab.label)}: ${t(badge)}` : undefined} onClick={() => onToggleSheet(tab.id)}>
              <Icon name={tab.icon} size={18} />
              <span>{t(tab.label)}</span>
              {badge && <i className="hh-badge" data-status={chatStatus} />}
            </button>
          );
        })}
      </nav>
      {!isViewer && <button type="button" className="hh-export" data-hh-tab="export" onClick={() => onToggleSheet('export')}>
        {exporting ? t('{n} 个导出', { n: Math.max(1, bar.exportJobCount ?? 0) }) : t('导出')}
      </button>}
      <button type="button" className="hh-tab" aria-pressed={sheet === 'menu'} data-hh-tab="menu" onClick={() => onToggleSheet('menu')}>
        <Icon name="list" size={20} /><span>{t('菜单')}</span>
      </button>
    </header>
  );
}
