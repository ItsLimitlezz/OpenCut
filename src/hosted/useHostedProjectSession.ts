// Connects ProjectSession to the page: opens it, feeds it the editor's document, and tells it when the page
// sleeps, wakes or goes away.
import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { PlayerRef } from '@remotion/player';
import type { EditorCommands } from '../editor/store';
import type { ProjectDoc } from '../editor/types';
import { t } from '../i18n/locale';
import { HEADER_W, PX_PER_FRAME } from '../components/timeline/timelineUtil';
import { acknowledgeIngestedGenerationResults } from '../persist/jobRegistryStore';
import { loadTimelineView, saveTimelineView } from '../persist/sessionPrefs';
import { showAppToast } from '../ui/appToast';
import type { EditorView } from '../../shared/hosted-editor';
import { activeSession, setActiveSession } from './activeSession';
import { browserDrafts, windowId } from './drafts';
import { callOnLeave, callOperation } from './headlessClient';
import { goToLogin, leaving } from './leaving';
import { hostedPage } from './hostedMode';
import { readHostedDocument } from './hostedProjects';
import { onOtherUser } from './ownStorage';
import { ProjectSession } from './projectSession';
import { codeOf, messageOf } from './retry';
import type { OpenedProject, SessionState } from './sessionState';

/** Room between the left edge of the timeline and a playhead that comes from another machine. */
const PLAYHEAD_MARGIN_PX = 240;

/** Puts the timeline where the person left it, on this machine or another one. */
function restoreView(projectId: string, { timelineId, frame, zoom }: EditorView): void {
  const here = loadTimelineView(projectId, timelineId);
  if (here?.playhead === frame) return;
  const scale = PX_PER_FRAME * (zoom ?? here?.zoom ?? 1);
  saveTimelineView(projectId, timelineId, {
    playhead: frame,
    ...(zoom === undefined ? {} : { zoom }),
    scrollLeft: Math.max(0, HEADER_W + frame * scale - PLAYHEAD_MARGIN_PX),
  });
}

function savedView(projectId: string, timelineId: string): Omit<EditorView, 'timelineId'> | null {
  const view = loadTimelineView(projectId, timelineId);
  return view && { frame: view.playhead, zoom: view.zoom };
}

/** Opens a project for this window until `signal` aborts. */
export async function openHostedProject(projectId: string, signal: AbortSignal): Promise<OpenedProject> {
  const session = new ProjectSession({
    projectId,
    clientId: await windowId(),
    call: callOperation,
    drafts: browserDrafts,
    readDocument: readHostedDocument,
    // Only admins generate media, and only that keeps results to acknowledge.
    onSaved: hostedPage()?.user.isAdmin
      ? (doc) => { void acknowledgeIngestedGenerationResults(projectId, doc.assets).catch(() => undefined); }
      : undefined,
  });
  signal.addEventListener('abort', () => {
    if (activeSession() === session) setActiveSession(null);
    session.close();
  });
  signal.throwIfAborted();
  const opened = await session.open();
  signal.throwIfAborted();
  if (opened.view) restoreView(projectId, opened.view);
  session.readView = (timelineId) => savedView(projectId, timelineId);
  setActiveSession(session);
  return opened;
}

export type HostedProjectLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly doc: ProjectDoc; readonly name: string }
  | { readonly kind: 'failed'; readonly message: string };

function failureText(error: unknown): string {
  const code = codeOf(error);
  if (code === 'offline') return t('服务器没有响应。请检查网络连接后重试。');
  if (code === 'not_found' || code === 'forbidden') return t('你已无法访问此工程。');
  return messageOf(error);
}

/** The project of the page. Another `attempt` opens it again. */
export function useHostedProject(projectId: string, attempt: number): HostedProjectLoad {
  const [load, setLoad] = useState<HostedProjectLoad>({ kind: 'loading' });
  useEffect(() => {
    const closing = new AbortController();
    setLoad({ kind: 'loading' });
    openHostedProject(projectId, closing.signal).then(
      ({ doc, name }) => setLoad({ kind: 'ready', doc, name }),
      (error: unknown) => {
        if (closing.signal.aborted) return;
        if (codeOf(error) === 'unauthenticated') void goToLogin();
        else setLoad({ kind: 'failed', message: failureText(error) });
      },
    );
    return () => closing.abort();
  }, [projectId, attempt]);
  return load;
}

const NO_SESSION: SessionState = { canEdit: true, isViewer: false, notice: null, conflict: null };
const unsubscribed = () => () => undefined;

export function useSessionState(): SessionState {
  const session = activeSession();
  return useSyncExternalStore(session?.subscribe ?? unsubscribed, session?.getState ?? (() => NO_SESSION));
}

const LEAVE_MS = 8_000;

/** Takes the place of the local autosave. Returns whether the project can be left. */
export function useHostedAutosave(
  projectId: string,
  doc: ProjectDoc,
  { showDoc }: Pick<EditorCommands, 'showDoc'>,
  playerRef: RefObject<PlayerRef | null>,
): () => Promise<boolean> {
  // Both at once: no change may be made on a document that a newer one is about to replace, because it would
  // be saved over the newer one.
  useLayoutEffect(() => { activeSession(projectId)?.update(doc); }, [projectId, doc]);
  useEffect(() => activeSession(projectId)?.onDocument((next) => flushSync(() => showDoc(next))), [projectId, showDoc]);
  useEffect(() => {
    const session = activeSession(projectId);
    if (!session) return;
    session.readView = (timelineId) => {
      const view = savedView(projectId, timelineId);
      // The timeline notes the playhead only now and then.
      return view && { ...view, frame: playerRef.current?.getCurrentFrame() ?? view.frame };
    };
  }, [projectId, playerRef]);
  return useCallback(async () => {
    const session = activeSession(projectId);
    session?.reportView();
    if (!session || await session.flush(LEAVE_MS)) return true;
    await session.keepDraft();
    // The project list says that they are still here.
    if (session.isKept) return true;
    showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
    return false;
  }, [projectId]);
}

/** Somebody else uses this browser now, so nothing of the first person may stay on the screen. */
async function makeRoom(): Promise<void> {
  document.getElementById('root')?.remove();
  await activeSession()?.keepDraft();
  leaving.now = true;
  window.history.replaceState(null, '', '/');
  window.location.reload();
}

/** Listens to the page for as long as it lives. */
export function startHostedPage(userId: string): void {
  onOtherUser(userId, () => { void makeRoom(); });
  window.addEventListener('online', () => activeSession()?.wake());
  window.addEventListener('pageshow', ({ persisted }) => { if (persisted) activeSession()?.wake(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') activeSession()?.wake();
    else void activeSession()?.keepDraft();
  });
  window.addEventListener('beforeunload', (event) => {
    const session = activeSession();
    if (leaving.now || !session?.hasUnsavedChanges) return;
    void session.keepDraft();
    event.preventDefault();
  });
  window.addEventListener('pagehide', () => {
    const session = activeSession();
    if (!session) return;
    void session.keepDraft();
    const view = session.takeView();
    if (view) callOnLeave('save_editor_view', view);
    const lease = session.takeLease();
    if (lease) callOnLeave('release_writer', lease);
  });
}
