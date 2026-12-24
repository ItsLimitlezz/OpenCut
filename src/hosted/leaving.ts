// Leaves the page on purpose, with the unsaved changes kept in this browser.
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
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
  window.location.assign('/login');
}

const SAVE_WAIT_MS = 5000;

/** Ends the login, after the last changes are saved. */
export async function logOut(): Promise<void> {
  // Without a connection the browser keeps the changes, and asks before it leaves this page.
  await Promise.race([
    flushBeforeStorageRelocation().catch(() => undefined),
    new Promise((resolve) => { setTimeout(resolve, SAVE_WAIT_MS); }),
  ]);
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/logout';
  document.body.append(form);
  form.submit();
  form.remove();
}
