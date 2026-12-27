// Says in one line why a project cannot be edited or saved now, and offers the way out.
import { navigateTo } from '../app/appShell';
import { useT } from '../i18n/locale';
import { activeSession } from './activeSession';
import { goToLogin } from './leaving';
import { Note, NoteButton } from './notes';
import { reported } from './reported';
import type { Notice } from './sessionState';

type Translate = ReturnType<typeof useT>;

function textOf(notice: Notice, t: Translate): string {
  switch (notice.kind) {
    case 'viewer': return t('仅可查看。其他人的改动会实时显示。');
    case 'writer': return notice.writer.isYou
      ? t('你正在另一个窗口中编辑此工程。')
      : t('{name} 正在编辑。你可以查看，改动会实时显示。', { name: notice.writer.name });
    case 'undecided': return t('你的改动尚未保存到服务器。');
    case 'offline': return notice.unsaved
      ? t('连接已断开。你的改动保存在此浏览器中，恢复连接后会自动保存。')
      : t('连接已断开，正在重试…');
    case 'logged-out': return notice.unsaved
      ? t('登录已失效。你的改动保存在此浏览器中，重新登录后会继续保存。')
      : t('登录已失效。请重新登录后继续。');
    case 'no-access': return t('你已无法访问此工程。');
    case 'deleted': return t('此工程已被删除。');
    case 'refused': return t('服务器未保存你的改动：{reason}', { reason: notice.message });
  }
}

export function ReadOnlyBanner({ notice }: { notice: Notice }) {
  const t = useT();
  return (
    <Note text={textOf(notice, t)}>
      {notice.kind === 'writer' && (
        <NoteButton onClick={() => void reported(activeSession()!.takeOver())}>{t('接手编辑')}</NoteButton>
      )}
      {notice.kind === 'undecided' && (
        <NoteButton onClick={() => activeSession()?.hideConflict(false)}>{t('处理…')}</NoteButton>
      )}
      {notice.kind === 'logged-out' && (
        <NoteButton onClick={() => void goToLogin()}>{t('重新登录')}</NoteButton>
      )}
      {(notice.kind === 'no-access' || notice.kind === 'deleted') && (
        <NoteButton onClick={() => navigateTo('#/')}>{t('返回工程列表')}</NoteButton>
      )}
    </Note>
  );
}
