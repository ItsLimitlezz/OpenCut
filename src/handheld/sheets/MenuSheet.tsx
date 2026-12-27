import { useMemo, useRef, useState, type ReactNode } from 'react';
import { ExportHistory } from '../../components/ExportHistory';
import { GenerationActivity } from '../../components/GenerationActivity';
import { Icon, type IconName } from '../../components/icons';
import type { EditorWorkspaceViewProps } from '../../editor/EditorWorkspaceView';
import { mayUseProviders, onOwnMachine } from '../../hosted/availability';
import { HostedExports } from '../../hosted/HostedExports';
import { hostedPage } from '../../hosted/hostedMode';
import { HostedSuggestions } from '../../hosted/HostedSuggestions';
import { logOut } from '../../hosted/leaving';
import { useSessionState } from '../../hosted/useHostedProjectSession';
import { ALL_LOCALES, getLocale, setLocale, useT, type Locale } from '../../i18n/locale';
import { invokeAction } from '../../shortcuts/actionRegistry';
import { applySkin, getSkin, SKINS } from '../../skins';
import { showAppToast } from '../../ui/appToast';
import { confirmDialog } from '../dialogs/dialogs';
import { useFocusScope } from '../focus/useFocusScope';
import { PadRemapPanel } from '../gamepad/PadRemapPanel';
import { padInputLabel } from '../gamepad/padActions';
import { effectivePadMap, padInputFor } from '../gamepad/padmap';
import { renameProject } from '../HandheldTopBar';
import { backToApp } from '../../hosted/appWindow';
import { quitWhenSaved, switchLayout } from '../leave';
import { editorMenuSections, searchActions, type MenuAction } from './menuActions';
import { SHEET_TABS, type SheetId } from './sheets';

const LOCALE_NAMES: Record<Locale, string> = {
  zh: '中文', en: 'English', it: 'Italiano', ru: 'Русский', ko: '한국어', th: 'ไทย',
};

interface MenuSheetProps {
  bar: EditorWorkspaceViewProps['topBar'];
  onOpenSheet: (sheet: SheetId) => void;
  onOpenSettings: () => void;
  onOpenMcpGuide: () => void;
  onClose: () => void;
}

interface AppAction extends MenuAction { readonly icon: IconName }

function PadBadge({ id }: { id: string }) {
  const input = padInputFor('main', id);
  return input ? <kbd>{padInputLabel(input, effectivePadMap().swapSticks)}</kbd> : null;
}

/** A top-bar widget that brings its own window. Its button is stretched over the row. */
function WidgetRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="hh-row hh-row-widget">{children}<span>{label}</span></div>;
}

function SkinSelect({ label }: { label: string }) {
  const t = useT();
  const [skin, setSkin] = useState(getSkin);
  return (
    <label className="hh-row">
      <Icon name="brush" size={20} /><span>{label}</span>
      <select value={skin} aria-label={label} onChange={(event) => { applySkin(event.target.value); setSkin(event.target.value); }}>
        {SKINS.map((entry) => <option key={entry.id} value={entry.id}>{t(entry.nameZh)}</option>)}
      </select>
    </label>
  );
}

function LanguageSelect({ label }: { label: string }) {
  return (
    <label className="hh-row">
      <Icon name="text" size={20} /><span>{label}</span>
      <select value={getLocale()} aria-label={label} onChange={(event) => setLocale(event.target.value as Locale)}>
        {ALL_LOCALES.map((locale) => <option key={locale} value={locale}>{LOCALE_NAMES[locale]}</option>)}
      </select>
    </label>
  );
}

/** Controller settings in place of the menu; B goes back to it. */
function ControllerSettings({ onBack }: { onBack: () => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useFocusScope(ref, { active: true, onDismiss: onBack });
  return (
    <div ref={ref} className="hh-controller">
      <header className="hh-sheet-head">
        <button type="button" className="hh-icon-button hh-back" aria-label={t('返回菜单')} onClick={onBack}><Icon name="chevronDown" size={20} /></button>
        <h2>{t('手柄按键')}</h2>
      </header>
      <div className="hh-sheet-body hh-menu-body"><PadRemapPanel /></div>
    </div>
  );
}

/** Every action, grouped and searchable, plus the project's windows and preferences. */
export function MenuSheet({ bar, onOpenSheet, onOpenSettings, onOpenMcpGuide, onClose }: MenuSheetProps) {
  const t = useT();
  const locale = getLocale();
  const ref = useRef<HTMLElement>(null);
  const [query, setQuery] = useState('');
  const [remapping, setRemapping] = useState(false);
  useFocusScope(ref, { active: true, restoreKey: 'hh-menu' });
  const { canEdit, isViewer } = useSessionState();
  const user = hostedPage()?.user;
  const sections = useMemo(() => editorMenuSections(locale, canEdit), [locale, canEdit]);

  const app = (id: string, icon: IconName, label: string, english: string, run: () => void): AppAction =>
    ({ id, icon, label: t(label), english, run });
  const invoke = (id: string) => () => { invokeAction(id, undefined, 'menu'); };
  const askToLogOut = async (name: string) => {
    if (!await confirmDialog(t('要退出 {name} 的登录吗？', { name }))) return;
    showAppToast(t('正在保存…'));
    await logOut();
  };
  const project: AppAction[] = [
    ...(isViewer ? [] : [app('rename', 'pencil', '重命名工程', 'Rename project', () => { void renameProject(t('重命名工程'), bar.projectName, bar.onRename); })]),
    ...(canEdit ? [app('save-version', 'bookmark', '保存版本', 'Save version', invoke('save-version'))] : []),
    app('open-history', 'history', '历史版本', 'Version history', invoke('open-history')),
    app('open-design', 'palette', '设计风格(品牌)', 'Design style (brand)', invoke('open-design')),
    ...(mayUseProviders() ? [app('settings', 'sliders', '设置', 'Settings, models, providers, keys', onOpenSettings)] : []),
    app('open-mcp-guide', 'plug', onOwnMachine() ? '外部 Agent 接入 (MCP)' : '连接你自己的 Claude Code', 'Connect external agents (MCP), Claude Code, keys', onOpenMcpGuide),
    app('controller', 'gamepad', '手柄按键', 'Controller buttons, left-handed', () => setRemapping(true)),
    app('keyboard-shortcuts', 'keyboard', '编辑快捷键', 'Edit keyboard shortcuts', invoke('keyboard-shortcuts')),
    app('desktop-layout', 'layoutPanel', '切换到桌面布局', 'Switch to the desktop layout', () => switchLayout('desktop')),
    ...(backToApp ? [app('back-to-app', 'x', '返回应用', 'Back to the app, leave the server', backToApp)] : []),
    ...(quitWhenSaved ? [app('quit', 'x', '退出 OpenChatCut', 'Quit, exit, close the app', quitWhenSaved)] : []),
    ...(user ? [app('log-out', 'lock', '退出登录', 'Log out, sign out', () => { void askToLogOut(user.name || user.login); })] : []),
  ];
  const panels: AppAction[] = [
    ...SHEET_TABS.map((tab) => app(`sheet-${tab.id}`, tab.icon, tab.label, tab.id, () => onOpenSheet(tab.id))),
    app('sheet-timeline', 'layoutPanel', '完整时间线', 'Full timeline, tracks, voiceover', () => onOpenSheet('timeline')),
    ...(isViewer ? [] : [app('open-export', 'download', '导出', 'Export', () => onOpenSheet('export'))]),
  ];
  const all: MenuAction[] = [...panels, ...project, ...sections.flatMap((section) => section.actions)];
  const found = query.trim() ? searchActions(all, query) : null;
  // Panels and the controller list replace the menu themselves; the rest acts on what is behind it.
  const run = (action: MenuAction) => {
    if (action.id !== 'controller' && !action.id.startsWith('sheet-')) onClose();
    action.run();
  };
  const row = (action: MenuAction & { icon?: IconName }) => (
    <button key={action.id} type="button" className="hh-row" data-hh-autofocus={action === panels[0] || undefined} onClick={() => run(action)}>
      {action.icon && <Icon name={action.icon} size={20} />}
      <span>{action.label}</span><PadBadge id={action.id} />
    </button>
  );

  return (
    <section ref={ref} className="hh-sheet hh-sheet-menu" aria-label={t('菜单')}>
      {remapping && <ControllerSettings onBack={() => setRemapping(false)} />}
      <header className="hh-sheet-head">
        <label className="hh-search">
          <Icon name="search" size={18} />
          <input type="search" value={query} placeholder={t('搜索所有操作')} aria-label={t('搜索所有操作')}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && found?.[0]) run(found[0]); }} />
        </label>
        <button type="button" className="hh-icon-button" aria-label={t('关闭')} onClick={onClose}><Icon name="x" size={20} /></button>
      </header>
      <div className="hh-sheet-body hh-menu-body">
        {found ? (
          <div className="hh-rows">
            {found.map(row)}
            {found.length === 0 && <p className="hh-empty">{t('没有匹配的操作')}</p>}
          </div>
        ) : (
          <>
            <h3>{t('面板')}</h3>
            <div className="hh-rows">{panels.map(row)}</div>
            <h3>{t('工程和应用')}</h3>
            <div className="hh-rows">
              {project.map(row)}
              {mayUseProviders() && <WidgetRow label={t('生成任务')}><GenerationActivity projectId={bar.projectId} onResume={bar.onResumeGeneration} /></WidgetRow>}
              {user && !isViewer && <WidgetRow label={t('修改建议')}><HostedSuggestions projectId={bar.projectId} /></WidgetRow>}
              <WidgetRow label={t('导出历史')}>{user ? <HostedExports projectId={bar.projectId} /> : <ExportHistory />}</WidgetRow>
              <SkinSelect label={t('皮肤')} />
              <LanguageSelect label={t('界面语言')} />
            </div>
            {sections.map((section) => (
              <div key={section.id} className="hh-menu-section">
                <h3>{section.label}</h3>
                <div className="hh-rows">{section.actions.map(row)}</div>
              </div>
            ))}
          </>
        )}
      </div>
    </section>
  );
}
