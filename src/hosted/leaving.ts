// Leaves the page on purpose, with the unsaved changes kept in this browser.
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
