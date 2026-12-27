// Asks what happens to changes that the server cannot take as they are. Nothing is overwritten or lost
// without a click, and closing the dialog keeps the changes in this browser.
import { useState } from 'react';
import { navigateTo } from '../app/appShell';
import { useT } from '../i18n/locale';
import { theme, themeAlpha } from '../theme';
import { showAppToast } from '../ui/appToast';
import { activeSession } from './activeSession';
import { useDialogKeyboard } from './dialogKeyboard';
import { NoteButton } from './notes';
import { reported } from './reported';
import type { Conflict } from './sessionState';

function titleOf(conflict: Conflict, t: ReturnType<typeof useT>): string {
  if (conflict.cause === 'changed') return t('此工程已在别处更改');
  if (conflict.cause === 'access') return conflict.isDeleted ? t('此工程已被删除') : t('你已无法编辑此工程');
  return conflict.writer.isYou
    ? t('你正在另一个窗口中编辑此工程')
    : t('{name} 正在编辑此工程', { name: conflict.writer.name });
}

export function ConflictDialog({ conflict, projectName, refresh }: {
  conflict: Conflict; projectName: string; refresh: () => Promise<void>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const session = activeSession()!;
  const dialogRef = useDialogKeyboard(() => session.hideConflict());
  const run = async (work: Promise<unknown>) => {
    setBusy(true);
    await reported(work);
    setBusy(false);
  };
  const saveCopy = async () => {
    const name = t('{name}（我的副本）', { name: projectName });
    const id = await session.saveAsCopy(name);
    await refresh();
    showAppToast(t('你的改动已另存为「{name}」', { name }));
    navigateTo(`#/editor/${id}`);
  };
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 190, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
      background: themeAlpha.shadow(0.55), fontFamily: '"Hanken Grotesk", system-ui, sans-serif',
    }}>
      <div
        ref={dialogRef}
        role="dialog"
        className="cc-hosted-touch"
        aria-modal
        aria-labelledby="cc-conflict-title"
        tabIndex={-1}
        style={{
          outline: 'none', width: 460, maxWidth: '100%', padding: 20, display: 'grid', gap: 12, borderRadius: 6,
          background: theme.panel, color: theme.text, border: `0.5px solid ${theme.border}`,
          boxShadow: `0 20px 60px ${themeAlpha.shadow(0.5)}`,
        }}
      >
        <b id="cc-conflict-title" style={{ fontSize: 14 }}>{titleOf(conflict, t)}</b>
        <span style={{ color: theme.textDim, fontSize: 12.5, lineHeight: 1.6 }}>
          {t('你有改动尚未保存到服务器。它们仍保存在此浏览器中。请选择如何处理。')}
          {conflict.cause === 'access' && conflict.isDeleted && <><br />{t('若要保留，请尽快另存为副本：工程从回收站中彻底删除一天后，服务器会删除它的媒体文件。')}</>}
        </span>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end' }}>
          <NoteButton disabled={busy} onClick={() => session.hideConflict()}>{t('稍后决定')}</NoteButton>
          <NoteButton disabled={busy} onClick={() => void run(session.useServerVersion())}>{t('放弃我的改动')}</NoteButton>
          {conflict.cause === 'writer' && (
            <NoteButton disabled={busy} onClick={() => void run(session.takeOver())}>{t('接手编辑并保存')}</NoteButton>
          )}
          <NoteButton isMain disabled={busy} onClick={() => void run(saveCopy())}>{t('将我的改动另存为副本')}</NoteButton>
        </div>
      </div>
    </div>
  );
}
