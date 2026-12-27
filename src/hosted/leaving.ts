// Leaves the page on purpose, with the unsaved changes kept in this browser.
import { SERVER_WINDOW } from '../../shared/server-connection';
import { getUiMode } from '../handheld/uiMode';
import { t } from '../i18n/locale';
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
import { showAppToast } from '../ui/appToast';
import { activeSession } from './activeSession';
import { rememberPlace } from './ownStorage';

/** Set once the page goes, so that the browser does not ask whether to stay. */
export const leaving = { now: false };

/** The login page, and then back to the same place. */
export async function goToLogin(): Promise<void> {
  if (leaving.now) return;
  leaving.now = true;
  await activeSession()?.keepDraft();
  rememberPlace();
  // The editor may be drawn in a frame (pageScale.ts), and the login page refuses to be in one.
  (window.top ?? window).location.assign('/login');
}

const SAVE_WAIT_MS = 5000;

/** Whether this page can go without losing work. If not, it says so. */
export async function readyToLeave(): Promise<boolean> {
  const session = activeSession();
  // What the server does not take now stays in the storage of this window, which offers it at the next visit.
  if (session && !await session.flush(SAVE_WAIT_MS)) await session.keepDraft();
  if (session && !session.isKept) {
    showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
    return false;
  }
  leaving.now = true;
  return true;
}

/** Ends the login, after the last changes are saved. */
export async function logOut(): Promise<void> {
  // Without a connection the browser keeps the changes, and asks before it leaves this page.
  await Promise.race([
    flushBeforeStorageRelocation().catch(() => undefined),
    new Promise((resolve) => { setTimeout(resolve, SAVE_WAIT_MS); }),
  ]);
  // That question does not listen to a controller, and a window of the desktop app does not even ask it.
  const cannotAsk = getUiMode() === 'handheld' || navigator.userAgent.includes(SERVER_WINDOW);
  if (cannotAsk && activeSession()?.hasUnsavedChanges) {
    return showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
  }
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/logout';
  form.target = '_top';
  document.body.append(form);
  form.submit();
  form.remove();
}
