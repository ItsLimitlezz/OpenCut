// Where the server keeps its files, and the move to another folder. One state for all of the page, because a move
// goes on when Settings are closed.
import { useSyncExternalStore } from 'react';
import {
  MOVE_PARAM, SERVER_STORAGE_PATH, type ServerMoveProgress, type ServerStorage, type ServerStorageChange,
} from '../../shared/hosted-editor';
import { t } from '../i18n/locale';
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
import { showAppToast } from '../ui/appToast';
import { callRoute } from './headlessClient';
import { goToLogin } from './leaving';
import { isPassing, within } from './patience';
import { codeOf } from './retry';

export interface StorageState {
  readonly status: ServerStorage | null;
  /** While it is set, the server may be away. */
  readonly moving: ServerMoveProgress['moving'] | null;
  /** The server has not said anything for a long time. */
  readonly isSilent: boolean;
  readonly isDone: boolean;
  readonly error: unknown;
}

const POLL_MS = 2000;
/** The server looks at every file before it begins. */
const ANSWER_MS = 10 * 60_000;
const SILENT_MS = 5 * 60_000;
const BEGINNING: ServerMoveProgress['moving'] = { phase: 'copying', doneBytes: 0, totalBytes: 0 };

let state: StorageState = { status: null, moving: null, isSilent: false, isDone: false, error: null };
const listeners = new Set<() => void>();
function change(next: Partial<StorageState>): void {
  state = { ...state, ...next };
  listeners.forEach((notify) => { notify(); });
}
export const storageState = (): StorageState => state;
export function useServerStorage(): StorageState {
  return useSyncExternalStore((notify) => {
    listeners.add(notify);
    return () => { listeners.delete(notify); };
  }, storageState, storageState);
}

let following = false;

/** Until the server is back. Meanwhile it goes away and comes back, which is no error. */
async function follow(id: string): Promise<void> {
  if (following) return;
  following = true;
  let heard = Date.now();
  try {
    for (;;) {
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
      const answer = await callRoute<ServerStorage | ServerMoveProgress>(
        `${SERVER_STORAGE_PATH}?${MOVE_PARAM}=${id}`, { signal: within(POLL_MS * 5) },
      ).catch((error: unknown) => {
        if (isPassing(error)) return null;
        throw error;
      });
      if (!answer) {
        change({ isSilent: Date.now() - heard > SILENT_MS });
        continue;
      }
      heard = Date.now();
      if ('moving' in answer) {
        change({ moving: answer.moving, isSilent: false });
        continue;
      }
      change({ status: answer, moving: null, isSilent: false, isDone: !answer.error });
      return showAppToast(answer.error ? t('服务器的文件没有移动，一切保持原样。') : t('服务器的文件已移动。'), { error: Boolean(answer.error) });
    }
  } catch (error) {
    change({ moving: null, isSilent: false, error });
    if (codeOf(error) === 'unauthenticated') void goToLogin();
  } finally {
    following = false;
  }
}

export async function loadStorage(): Promise<void> {
  if (following) return;
  try {
    const answer = await callRoute<ServerStorage | ServerMoveProgress>(SERVER_STORAGE_PATH, { signal: within(ANSWER_MS) });
    if (!('moving' in answer)) return change({ status: answer, error: null });
    // Somebody else began it.
    change({ moving: answer.moving, error: null });
    void follow('');
  } catch (error) {
    change({ error });
  }
}

export async function moveStorage(body: ServerStorageChange): Promise<void> {
  if (following || state.moving) return;
  change({ moving: BEGINNING, isDone: false, error: null });
  try {
    await flushBeforeStorageRelocation().catch(() => { throw new Error(t('工程仍未保存，因此没有移动文件。请稍后重试。')); });
    const { move } = await callRoute<{ move: string }>(SERVER_STORAGE_PATH, { body, signal: within(ANSWER_MS) });
    void follow(move);
  } catch (error) {
    change({ moving: null, error });
  }
}
