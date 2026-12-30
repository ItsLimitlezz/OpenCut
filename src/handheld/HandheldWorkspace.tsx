import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { mayUseProviders, onOwnMachine } from '../hosted/availability';
import { HostedUploadStatus } from '../hosted/HostedUploadStatus';
import { ReadOnlyBanner } from '../hosted/ReadOnlyBanner';
import { useSessionState } from '../hosted/useHostedProjectSession';
import { useT } from '../i18n/locale';
import { bindAction } from '../shortcuts/actionRegistry';
import { RecordingHost } from '../recording/RecordingHost';
import { useRecorder } from '../recording/recorder';
import { AppToastHost } from '../ui/AppToastHost';
import { showAppToast } from '../ui/appToast';
import { ClipMenu } from './ClipMenu';
import { forgetFocus, useFocusScope } from './focus/useFocusScope';
import { HandheldTimeline, type HandheldTimelineControl } from './timeline/HandheldTimeline';
import { FileBrowserSheet } from './FileBrowserSheet';
import { useFileInputs } from './fileInputs';
import { FocusLayer } from './FocusLayer';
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
import { TurnPhone } from './TurnPhone';
import { useSheets } from './useSheets';

// Opening a panel or moving a trim edge renders this shell; on a long timeline
// these take seconds if they render along with it.
const Chat = memo(ChatPanel);
const TrackView = memo(HandheldTimeline);
const DialogLayer = ({ children }: { children: ReactNode }) => <FocusLayer className="hh-dialogs">{children}</FocusLayer>;
const McpGuideDialog = lazy(() => loadMcpGuideDialog().then((module) => ({ default: module.McpGuideDialog })));

/** Route the controller to this workspace. The target is registered once and always reads the newest host. */
function useWorkspacePad(host: PadHost): void {
  const live = useRef(host);
  useEffect(() => { live.current = host; });
  useEffect(() => {
    const target = editorPadTarget(() => live.current);
    // Another window, Steam's overlay or the lock screen is in front: nothing here may keep moving.
    // Focus moving into an iframe also blurs the window, with the page still in use.
    const leave = () => { if (document.hidden || !document.hasFocus()) { target.rest(); target.disconnect(); } };
    const release = setPadTarget(target);
    window.addEventListener('blur', leave);
    document.addEventListener('visibilitychange', leave);
    return () => {
      release();
      window.removeEventListener('blur', leave);
      document.removeEventListener('visibilitychange', leave);
    };
  }, []);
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
  const rootRef = useRef<HTMLDivElement>(null);
  const controlRef = useRef<HandheldTimelineControl>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const files = useFileInputs();
  const [quick, setQuick] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [clipMenuAt, setClipMenuAt] = useState<{ x: number; y: number } | null>(null);
  const sheets = useSheets(exportDialog ? exportDialog.onClose : null);
  const { sheet, open: openSheet, close: closeSheet, toggle: toggleSheet } = sheets;
  // A comment is written in the viewer's own popover, which a panel beside it would cover.
  const timeline = useMemo<TimelineProps>(() => ({ ...workspace.timeline, onReviewItem: (request) => {
    closeSheet();
    workspace.timeline.onReviewItem?.(request);
  } }), [workspace.timeline, closeSheet]);
  const { state, shortcutApiRef, playerRef } = timeline;
  const { canEdit, isViewer, notice } = useSessionState();
  const openAgent = useCallback(() => { if (mayUseProviders()) openSheet('agent'); }, [openSheet]);
  const toggleInspector = useCallback(() => toggleSheet('inspector'), [toggleSheet]);
  const browseFiles = useCallback(() => setBrowsing(true), []);
  useLayoutEffect(forgetFocus, []);
  // Before the panels' own scopes, so that closing one finds the main view to go back to.
  useFocusScope(rootRef, { active: !sheet, restoreKey: 'hh-main' });
  const agent = useAgentSheet(sheet === 'agent', openAgent, chatPanel.seed?.nonce);
  useEffect(() => bindAction('open-mcp-guide', () => setMcpOpen(true)), []);

  const { isChoosing, phase: recorder } = useRecorder();
  const isCounting = recorder === 'counting';
  // An open panel would keep the controller away from the bar that ends the recording.
  useEffect(() => { if (recorder === 'counting' || recorder === 'recording') closeSheet(); }, [recorder, closeSheet]);
  const hasSelection = !!state.selectedId;
  // Centred for the controller; the menu moves itself back onto the screen.
  const openClipMenu = () => { if (hasSelection && canEdit) setClipMenuAt({ x: window.innerWidth / 2, y: window.innerHeight / 4 }); };
  const overlay = browsing || !!files.pick || quick || !!clipMenuAt || mcpOpen || isChoosing || isCounting || !!(exportDialog || workspace.settingsDialog
    || workspace.designStylePanel || workspace.versionHistory || workspace.shortcutsDialog);
  // The open panel has the focus, so it has the buttons too: A must not apply a trim from there.
  const context = overlay || sheet ? 'sheet' : drag ? 'trim' : 'main';
  useWorkspacePad({
    context, control: controlRef, shortcutApi: shortcutApiRef, player: playerRef,
    closeSheet, stepSheet: sheets.step, openMenu: () => openSheet('menu'),
    openQuickMenu: () => setQuick(true), openClipMenu,
  });

  return (
    <div ref={rootRef} className="cc-editor-shell hh-workspace" data-sheet={sheet ?? undefined} data-docked={isDockedSheet(sheet) || undefined}>
      <HandheldTopBar bar={topBar} sheet={sheet} empty={state.items.length === 0} chatStatus={agent.status} onToggleSheet={toggleSheet} />
      <div className="hh-stage">
        {notice && <ReadOnlyBanner notice={notice} />}
        {sheet !== 'media' && <HostedUploadStatus />}
        <main className="hh-viewer" onClickCapture={(event) => {
          // The empty viewer's button opens the system's file picker; the file browser works with a controller.
          if (!onOwnMachine() || !(event.target as Element).closest('.cc-preview-empty')) return;
          event.stopPropagation();
          browseFiles();
        }}>
          {/* Its inspector button is only seen while no panel is open. */}
          <PreviewPanel {...previewPanel} inspectorOpen={false} onToggleInspector={toggleInspector} />
          {drag && <TrimPreview drag={drag} state={state} />}
        </main>
      </div>
      {sheet === 'timeline' ? <TimelineSheet workspace={workspace} onClose={closeSheet} /> : (
        <>
          <TransportBar playerRef={playerRef} canEdit={canEdit} hasItems={state.items.length > 0} hasSelection={hasSelection} trimming={!!drag}
            controlRef={controlRef} onFullTimeline={() => openSheet('timeline')}
            onClipMenu={(anchor) => {
              const { right, top } = anchor.getBoundingClientRect();
              setClipMenuAt({ x: right, y: top });
            }} />
          <div className="hh-timeline-row">
            <TrackView {...timeline} controlRef={controlRef} onTrimChange={setDrag} />
          </div>
        </>
      )}
      {sheets.libraryMounted && <LibrarySheet panel={libraryPanel} sheets={sheets} onBrowseFiles={onOwnMachine() ? browseFiles : undefined} />}
      {sheet === 'inspector' && <InspectorSheet workspace={workspace} onClose={closeSheet} />}
      {sheet === 'mixer' && <MixerSheet state={state} commands={timeline.commands} onClose={closeSheet} />}
      {/* Always mounted: unmounting the chat panel ends the run it is showing. */}
      {mayUseProviders() && (
        <div ref={agent.ref} className="hh-sheet hh-sheet-docked hh-agent" data-hh-sheet="agent" hidden={sheet !== 'agent'}>
          <Chat {...chatPanel} collapsed={sheet !== 'agent'} onToggleCollapse={closeSheet} onStatusChange={agent.setStatus} />
        </div>
      )}
      {sheet === 'menu' && (
        <MenuSheet bar={topBar} onOpenSheet={openSheet} onOpenSettings={() => chatPanel.onOpenSettings?.()}
          onOpenMcpGuide={() => setMcpOpen(true)} onClose={closeSheet} />
      )}
      <HintBar context={context} overlay={overlay} canEdit={canEdit} />
      {browsing && <FileBrowserSheet ctx={chatPanel.ctx} panel={libraryPanel} onClose={() => setBrowsing(false)} />}
      {files.pick && <FileBrowserSheet ctx={chatPanel.ctx} panel={libraryPanel} pick={files.pick} onClose={files.done} />}
      {quick && (
        <QuickMenu canUndo={topBar.canUndo} canRedo={topBar.canRedo} hasSelection={hasSelection} canEdit={canEdit} isViewer={isViewer} onOpenSheet={openSheet}
          onClipMenu={openClipMenu} onClose={() => setQuick(false)} />
      )}
      <ClipMenu timeline={timeline} at={clipMenuAt} onClose={() => setClipMenuAt(null)} onAddedToChat={openAgent} />
      <Suspense fallback={null}>
        {exportDialog && <FocusLayer className="hh-dialogs"><ExportDialog {...exportDialog} /></FocusLayer>}
        {workspace.settingsDialog && <FocusLayer className="hh-dialogs"><SettingsDialog {...workspace.settingsDialog} /></FocusLayer>}
        {workspace.designStylePanel && <FocusLayer className="hh-dialogs"><DesignStylePanel {...workspace.designStylePanel} /></FocusLayer>}
        {workspace.versionHistory && <FocusLayer className="hh-dialogs"><VersionHistory {...workspace.versionHistory} /></FocusLayer>}
        {workspace.shortcutsDialog && <FocusLayer className="hh-dialogs"><ShortcutsDialog {...workspace.shortcutsDialog} /></FocusLayer>}
        {mcpOpen && <FocusLayer className="hh-dialogs"><McpGuideDialog onClose={() => setMcpOpen(false)} /></FocusLayer>}
      </Suspense>
      <RecordingHost target={workspace.recording} layer={DialogLayer} />
      <div className="hh-dialogs"><AppToastHost /></div>
      <TurnPhone onHome={topBar.onHome} />
    </div>
  );
}
