import { useCallback, useEffect, useState } from 'react';
import { backdrop, card, emptyState, iconBtn, relTime, row } from '../components/exportHistoryView';
import { Icon } from '../components/icons';
import { TopBarIconButton } from '../components/TopBarIconButton';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { activeSession } from './activeSession';
import { useDialogKeyboard } from './dialogKeyboard';
import { NoteButton } from './notes';
import { codeOf, messageOf } from './retry';
import {
  acceptSuggestedEdit, changesOf, listSuggestedEdits, rejectSuggestedEdit, type SuggestedChange, type SuggestedEdit,
} from './suggestedEdits';
import { useSessionState } from './useHostedProjectSession';

const LOOK_EVERY_MS = 30_000;

function errorText(t: ReturnType<typeof useT>, error: unknown): string {
  switch (codeOf(error)) {
    case 'stale_revision': return t('工程在此期间已被修改，因此无法再采用此建议。请让你的 Agent 重新提出。');
    case 'project_busy': return t('有人正在编辑此工程。请等对方完成后重试。');
    case 'unsaved': return t('最近的更改尚未保存到服务器。请在保存后重试。');
    default: return messageOf(error);
  }
}

function Suggestion({ projectId, edit, mayDecide, isBusy, onDecide }: {
  projectId: string; edit: SuggestedEdit; mayDecide: boolean; isBusy: boolean; onDecide: (accept: boolean) => void;
}) {
  const t = useT();
  const [changes, setChanges] = useState<readonly SuggestedChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => { changesOf(projectId, edit.id).then(setChanges, (reason) => setError(messageOf(reason))); };
  return (
    <div style={{ ...row, flexDirection: 'column', alignItems: 'stretch', padding: '10px 12px' }}>
      <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{edit.summary}</div>
      <div style={note}>{edit.createdBy.name} · {relTime(edit.createdAt)}</div>
      {!changes && !error && <button type="button" onClick={load} style={link}>{t('查看具体更改')}</button>}
      {error && <div role="alert" style={{ ...note, color: theme.danger }}>{error}</div>}
      {changes && <ul style={{ margin: 0, paddingLeft: 18 }}>{changes.map(({ target, impact }, index) => <li key={index} style={note}>{target}: {impact}</li>)}</ul>}
      {edit.stale && <div style={{ ...note, color: theme.danger }}>{t('工程在此期间已被修改，因此无法再采用此建议。请让你的 Agent 重新提出。')}</div>}
      {mayDecide && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <NoteButton disabled={isBusy} onClick={() => onDecide(false)}>{t('拒绝')}</NoteButton>
          {!edit.stale && <NoteButton isMain disabled={isBusy} onClick={() => onDecide(true)}>{t('采用')}</NoteButton>}
        </div>
      )}
    </div>
  );
}

/** What agents want to change in the open project. An owner decides; everybody else who may edit can look. */
export function HostedSuggestions({ projectId }: { projectId: string }) {
  const t = useT();
  const { isViewer } = useSessionState();
  const [open, setOpen] = useState(false);
  const [edits, setEdits] = useState<readonly SuggestedEdit[] | null>(null);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => setOpen(false);
  const dialogRef = useDialogKeyboard(close, open);
  const mayDecide = activeSession(projectId)?.isOwner ?? false;

  const load = useCallback(() => listSuggestedEdits(projectId).then(setEdits), [projectId]);
  useEffect(() => {
    if (isViewer) return;
    // For the number at the button. The dialog says what went wrong, and the page already tells of a lost connection.
    const look = () => { if (document.visibilityState === 'visible') void load().catch(() => undefined); };
    look();
    const timer = setInterval(look, LOOK_EVERY_MS);
    return () => clearInterval(timer);
  }, [isViewer, load]);
  useEffect(() => {
    if (!open) return;
    setError(null);
    load().catch((reason: unknown) => setError(messageOf(reason)));
  }, [load, open]);

  const decide = async (edit: SuggestedEdit, accept: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await (accept ? acceptSuggestedEdit : rejectSuggestedEdit)(projectId, edit.id);
    } catch (reason) {
      setError(errorText(t, reason));
    }
    await load().catch(() => undefined);
    setBusy(false);
    dialogRef.current?.focus(); // The button that was pressed is gone.
  };
  if (isViewer) return null;
  const count = edits?.length ?? 0;
  const title = t('修改建议');
  return (
    <>
      <TopBarIconButton icon="pencil" label={count ? t('修改建议（{n}）', { n: count }) : title} onClick={() => setOpen(true)}
        badge={count > 0 && <span style={mark} />} />
      {open && (
        <div onClick={close} style={backdrop}>
          <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, width: 480, outline: 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
              <span style={{ color: theme.accent, lineHeight: 0 }}><Icon name="pencil" size={17} /></span>
              <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{title}</span>
              <button type="button" onClick={close} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
            </div>
            <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, minHeight: 120 }}>
              {error && <div role="alert" style={{ fontSize: 12.5, color: theme.danger }}>{error}</div>}
              {!edits && !error && <div style={emptyState}>{t('加载中…')}</div>}
              {edits?.length === 0 && <div style={emptyState}>{t('目前没有修改建议。已连接的 Agent 提出的建议会显示在这里。')}</div>}
              {edits && edits.length > 0 && !mayDecide && <p style={note}>{t('只有工程的所有者可以采用或拒绝建议。')}</p>}
              {edits?.map((edit) => (
                <Suggestion key={edit.id} projectId={projectId} edit={edit} mayDecide={mayDecide} isBusy={isBusy} onDecide={(accept) => void decide(edit, accept)} />
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

const note: React.CSSProperties = { margin: 0, fontSize: 11.5, lineHeight: 1.5, color: theme.textDim, overflowWrap: 'anywhere' };
const link: React.CSSProperties = {
  alignSelf: 'flex-start', padding: 0, border: 'none', background: 'none', font: 'inherit', fontSize: 11.5, color: theme.accent, cursor: 'pointer',
};
const mark: React.CSSProperties = { position: 'absolute', top: 2, right: 2, width: 7, height: 7, borderRadius: '50%', background: theme.accent };
