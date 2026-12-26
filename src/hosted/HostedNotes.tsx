import { useEffect, useState } from 'react';
import { navigateTo } from '../app/appShell';
import { getUiMode } from '../handheld/uiMode';
import { useT } from '../i18n/locale';
import { AppToastHost } from '../ui/AppToastHost';
import { ConflictDialog } from './ConflictDialog';
import { listLeftBehind, windowId, type LeftBehind } from './drafts';
import { Note, NoteButton } from './notes';
import { ReadOnlyBanner } from './ReadOnlyBanner';
import { useSessionState } from './useHostedProjectSession';

/** What stands in the way of the open project. */
export function HostedProjectNotes({ projectName, refresh }: { projectName: string; refresh: () => Promise<void> }) {
  const { notice, conflict } = useSessionState();
  return (
    <>
      {/* The handheld layout has it above the picture, where the controller gets to its button. */}
      {notice && getUiMode() === 'desktop' && <ReadOnlyBanner notice={notice} />}
      {conflict && <ConflictDialog conflict={conflict} projectName={projectName} refresh={refresh} />}
    </>
  );
}

/** After a project closes, its last save may still clear up its draft. */
const LOOK_AFTER_MS = 1_000;

/** Above the project list: a server that is away, or changes that only this browser has. */
export function HostedListNotes({ problem }: { problem?: string }) {
  const t = useT();
  const [draft, setDraft] = useState<LeftBehind>();
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      void windowId().then(listLeftBehind)
        .then(([first]) => { if (alive) setDraft(first); })
        .catch(() => undefined); // Without storage there is nothing to show.
    }, LOOK_AFTER_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);
  return (
    <>
      {problem ? <Note text={problem} /> : draft && (
        <Note text={t('「{name}」有改动只保存在此浏览器中，尚未保存到服务器。', { name: draft.name })}>
          <NoteButton onClick={() => navigateTo(`#/editor/${draft.projectId}`)}>{t('打开工程')}</NoteButton>
        </Note>
      )}
      <div style={{ fontFamily: '"Hanken Grotesk", system-ui, sans-serif' }}><AppToastHost /></div>
    </>
  );
}
