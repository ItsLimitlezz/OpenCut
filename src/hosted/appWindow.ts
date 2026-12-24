import { SERVER_WINDOW } from '../../shared/server-connection';
import { t } from '../i18n/locale';
import { showAppToast } from '../ui/appToast';
import { activeSession } from './activeSession';
import { hostedPage } from './hostedMode';
import { leaving } from './leaving';

const SAVE_WAIT_MS = 5000;

async function leave(): Promise<void> {
  const session = activeSession();
  // What the server does not take now stays in the storage of this window, which offers it at the next visit.
  if (session && !await session.flush(SAVE_WAIT_MS)) await session.keepDraft();
  if (session && !session.isKept) return showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
  leaving.now = true;
  window.close();
}

/** The way out of the window that the desktop app opened for this server, which has no title bar on a handheld. Null in a browser. */
export const backToApp = hostedPage() && navigator.userAgent.includes(SERVER_WINDOW) ? leave : null;
