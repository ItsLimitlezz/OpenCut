// After an update of the server, a window that was open still has the old program. It goes on working until it
// needs a part that it has not loaded yet, which the server no longer has.
import { readyToLeave } from './leaving';

/** Whether the server has another build than this window. False when it does not answer: then nothing is known. */
async function hasNewBuild(): Promise<boolean> {
  const ours = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.getAttribute('src');
  const response = await fetch('/', { cache: 'no-store' }).catch(() => null);
  if (!ours || !response?.ok || response.redirected) return false;
  return !(await response.text()).includes(ours);
}

export async function reloadPage(): Promise<void> {
  if (await readyToLeave()) window.location.reload();
}

export function reloadForNewBuild(): void {
  window.addEventListener('vite:preloadError', () => {
    void hasNewBuild().then((isNew) => { if (isNew) void reloadPage(); });
  });
}
