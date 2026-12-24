import { hostedPage } from '../hosted/hostedMode';
import { readyToLeave } from '../hosted/leaving';
import { t } from '../i18n/locale';
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
import { showAppToast } from '../ui/appToast';
import { quitApp, setUiMode, type UiMode } from './uiMode';

/**
 * The browser asks before it leaves a page with an unfinished save, in a dialog that a controller cannot
 * use, and the desktop app then stays open without a word. So the last edit is saved first.
 */
async function whenSaved(leave: () => void): Promise<void> {
  if (hostedPage()) {
    if (await readyToLeave()) leave();
    return;
  }
  try {
    await flushBeforeStorageRelocation();
  } catch {
    showAppToast(t('工程仍未保存，已阻止离开。请继续编辑以重试保存。'), { error: true });
    return;
  }
  leave();
}

export const switchLayout = (next: UiMode): void => { void whenSaved(() => setUiMode(next)); };

const quit = quitApp;
export const quitWhenSaved = quit && (() => { void whenSaved(quit); });
