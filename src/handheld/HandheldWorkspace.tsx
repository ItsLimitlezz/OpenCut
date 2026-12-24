import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { ChatStatus } from '../components/chat/chatPanelController';
import { ChatPanel } from '../components/chat/ChatPanel';
import { PreviewPanel } from '../components/PreviewPanel';
import { loadMcpGuideDialog } from '../components/settings/mcpGuideLoader';
import type { TimelineProps } from '../components/timeline/timelineTypes';
import type { Drag } from '../components/timeline/timelineUtil';
import type { EditorWorkspaceViewProps } from '../editor/EditorWorkspaceView';
import {
  DesignStylePanel, ExportDialog, SettingsDialog, ShortcutsDialog, VersionHistory,
} from '../editor/workspaceDialogs';
import { useWorkspaceDialogPrefetch } from '../editor/workspaceDialogLoaders';
import { useT } from '../i18n/locale';
import { bindAction } from '../shortcuts/actionRegistry';
import { AppToastHost } from '../ui/AppToastHost';
import { showAppToast } from '../ui/appToast';
import { ClipMenu } from './ClipMenu';
import { HandheldTimeline, type HandheldTimelineControl, useFocusScope } from './deps';
import { FileBrowserSheet } from './FileBrowserSheet';
import { editorPadTarget, type PadHost } from './handheldPad';
import { HandheldTopBar } from './HandheldTopBar';
import { HintBar } from './HintBar';
import { setPadTarget } from './padRouter';
import { QuickMenu } from './QuickMenu';
import { InspectorSheet } from './sheets/InspectorSheet';
import { LibrarySheet } from './sheets/LibrarySheet';
import { MenuSheet } from './sheets/MenuSheet';
import { MixerSheet } from './sheets/MixerSheet';
import { isDockedSheet } from './sheets/sheets';
import { TimelineSheet } from './sheets/TimelineSheet';
import { TransportBar } from './TransportBar';
import { TrimPreview } from './TrimPreview';
import { useSheets } from './useSheets';

const McpGuideDialog = lazy(() => loadMcpGuideDialog().then((module) => ({ default: module.McpGuideDialog })));

/** Route the controller to this workspace. The target is registered once and always reads the newest host. */
function useWorkspacePad(host: PadHost): void {
  const live = useRef(host);
  useEffect(() => { live.current = host; });
  useEffect(() => setPadTarget(editorPadTarget(() => live.current)), []);
}

/** The agent keeps its own panel mounted; this reports what it does while the panel is out of sight. */
function useAgentSheet(visible: boolean, open: () => void, seedNonce: number | undefined) {
  const t = useT();
  const [status, setStatus] = useState<ChatStatus>('idle');
  const ref = useRef<HTMLDivElement>(null);
  useFocusScope(ref, { active: visible, restoreKey: 'hh-agent' });
  useEffect(() => bindAction('ask-ai', open), [open]);
  // Another panel wrote something into the message box ("ask the agent about this").
  const firstSeed = useRef(seedNonce);
  useEffect(() => { if (seedNonce !== firstSeed.current) open(); }, [seedNonce, open]);
  useEffect(() => {
    if (status === 'review' && !visible) showAppToast(t('Agent 在等你确认'));
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps -- once per request, not on every visit
  return { ref, status, setStatus };
}

/** The editor for a 7-inch screen: viewer, transport and timeline, with one panel at a time beside them. */
export function HandheldWorkspace(workspace: EditorWorkspaceViewProps) {
  useWorkspaceDialogPrefetch();
  const { chatPanel, exportDialog, libraryPanel, previewPanel, topBar } = workspace;
  const controlRef = useRef<HandheldTimelineControl>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [quick, setQuick] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [clipMenuAt, setClipMenuAt] = useState<{ x: number; y: number } | null>(null);
  const sheets = useSheets(exportDialog ? exportDialog.onClose : null);
  const { sheet, open: openSheet, close: closeSheet } = sheets;
  // A comment is written in the viewer's own popover, which a panel beside it would cover.
  const timeline = { ...workspace.timeline, onReviewItem: (request: Parameters<NonNullable<TimelineProps['onReviewItem']>>[0]) => {
    closeSheet();
    workspace.timeline.onReviewItem?.(request);
  } };
  const { state, shortcutApiRef, playerRef } = timeline;
  const openAgent = useCallback(() => openSheet('agent'), [openSheet]);
  const agent = useAgentSheet(sheet === 'agent', openAgent, chatPanel.seed?.nonce);
  useEffect(() => bindAction('open-mcp-guide', () => setMcpOpen(true)), []);

  const hasSelection = !!state.selectedId;
  // Centred for the controller; the menu moves itself back onto the screen.
  const openClipMenu = () => { if (hasSelection) setClipMenuAt({ x: window.innerWidth / 2, y: window.innerHeight / 4 }); };
  const context = drag ? 'trim' : sheet || browsing || quick || clipMenuAt ? 'sheet' : 'main';
  useWorkspacePad({
    context, control: controlRef, shortcutApi: shortcutApiRef, player: playerRef,
    closeSheet, stepSheet: sheets.step, openMenu: () => openSheet('menu'),
    toggleQuickMenu: () => setQuick((open) => !open), openClipMenu,
  });

  return (
    <div className="cc-editor-shell hh-workspace" data-sheet={sheet ?? undefined} data-docked={isDockedSheet(sheet) || undefined}>
      <HandheldTopBar bar={topBar} sheet={sheet} chatStatus={agent.status} onToggleSheet={sheets.toggle} />
      <main className="hh-viewer" onClickCapture={(event) => {
        // The empty viewer's button opens the system's file picker; the file browser works with a controller.
        if (!(event.target as Element).closest('.cc-preview-empty')) return;
        event.stopPropagation();
        setBrowsing(true);
      }}>
        <PreviewPanel {...previewPanel} inspectorOpen={sheet === 'inspector'} onToggleInspector={() => sheets.toggle('inspector')} />
        {drag && <TrimPreview drag={drag} state={state} />}
      </main>
      {sheet === 'timeline' ? <TimelineSheet workspace={workspace} onClose={closeSheet} /> : (
        <>
          <TransportBar playerRef={playerRef} hasItems={state.items.length > 0} hasSelection={hasSelection} trimming={!!drag}
            controlRef={controlRef} onFullTimeline={() => openSheet('timeline')}
            onClipMenu={(anchor) => {
              const { right, top } = anchor.getBoundingClientRect();
              setClipMenuAt({ x: right, y: top });
            }} />
          <div className="hh-timeline-row">
            <HandheldTimeline {...timeline} controlRef={controlRef} onTrimChange={setDrag} />
          </div>
        </>
      )}
      {sheets.libraryMounted && <LibrarySheet panel={libraryPanel} sheets={sheets} onBrowseFiles={() => setBrowsing(true)} />}
      {sheet === 'inspector' && <InspectorSheet workspace={workspace} onClose={closeSheet} />}
      {sheet === 'mixer' && <MixerSheet state={state} commands={timeline.commands} onClose={closeSheet} />}
      {/* Always mounted: unmounting the chat panel ends the run it is showing. */}
      <div ref={agent.ref} className="hh-sheet hh-sheet-docked hh-agent" data-hh-sheet="agent" hidden={sheet !== 'agent'}>
        <ChatPanel {...chatPanel} collapsed={sheet !== 'agent'} onToggleCollapse={closeSheet} onStatusChange={agent.setStatus} />
      </div>
      {sheet === 'menu' && (
        <MenuSheet bar={topBar} onOpenSheet={openSheet} onOpenSettings={() => chatPanel.onOpenSettings?.()}
          onOpenMcpGuide={() => setMcpOpen(true)} onClose={closeSheet} />
      )}
      <HintBar context={context} />
      {browsing && <FileBrowserSheet ctx={chatPanel.ctx} panel={libraryPanel} onClose={() => setBrowsing(false)} />}
      {quick && (
        <QuickMenu canUndo={topBar.canUndo} canRedo={topBar.canRedo} hasSelection={hasSelection} onOpenSheet={openSheet}
          onClipMenu={openClipMenu} onClose={() => setQuick(false)} />
      )}
      <ClipMenu timeline={timeline} at={clipMenuAt} onClose={() => setClipMenuAt(null)} onAddedToChat={openAgent} />
      <div className="hh-dialogs">
        <Suspense fallback={null}>
          {exportDialog && <ExportDialog {...exportDialog} />}
          {workspace.settingsDialog && <SettingsDialog {...workspace.settingsDialog} />}
          {workspace.designStylePanel && <DesignStylePanel {...workspace.designStylePanel} />}
          {workspace.versionHistory && <VersionHistory {...workspace.versionHistory} />}
          {workspace.shortcutsDialog && <ShortcutsDialog {...workspace.shortcutsDialog} />}
          {mcpOpen && <McpGuideDialog onClose={() => setMcpOpen(false)} />}
        </Suspense>
        <AppToastHost />
      </div>
    </div>
  );
}
