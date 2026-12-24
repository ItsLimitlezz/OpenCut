// Which layout this page runs: the desktop editor or the handheld one. Decided
// once per load, because switching live would unmount the chat panel and kill
// the run it is showing.

export type UiMode = 'desktop' | 'handheld';

const STORAGE_KEY = 'cc.uiMode';
const URL_PARAM = 'ui';
/** ROG Ally at 125% Windows scaling is 1536×864; taller touch screens are tablets and desktops. */
const HANDHELD_MAX_HEIGHT = 864;
/** Handheld sizes are written for this width; wider windows scale them up. */
const CANVAS_WIDTH = 1280;

const isUiMode = (value: string | null): value is UiMode => value === 'desktop' || value === 'handheld';

/** `?ui=` (the launchers use it), then the saved choice, then a small screen driven by touch. */
export function resolveUiMode(input: {
  search: string;
  stored: string | null;
  coarse: boolean;
  height: number;
}): UiMode {
  const requested = new URLSearchParams(input.search).get(URL_PARAM);
  if (isUiMode(requested)) return requested;
  if (isUiMode(input.stored)) return input.stored;
  return input.coarse && input.height <= HANDHELD_MAX_HEIGHT ? 'handheld' : 'desktop';
}

function storedMode(): string | null {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

let mode: UiMode | null = null;

export function getUiMode(): UiMode {
  mode ??= typeof window === 'undefined' ? 'desktop' : resolveUiMode({
    search: window.location.search,
    stored: storedMode(),
    coarse: window.matchMedia('(pointer: coarse)').matches,
    height: window.screen.height,
  });
  return mode;
}

/** Save the choice and reload into it. */
export function setUiMode(next: 'auto' | UiMode): void {
  try {
    if (next === 'auto') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, next);
  } catch { /* private mode: the reload falls back to auto */ }
  // The launchers' ?ui= outranks the saved choice, so it has to go with it.
  const url = new URL(window.location.href);
  url.searchParams.delete(URL_PARAM);
  window.history.replaceState(null, '', url);
  window.location.reload();
}

/** Full screen has no title bar to close; a browser tab is closed with the browser. */
export const quitApp = typeof window !== 'undefined' && window.openChatCutDesktop
  ? () => { void window.openChatCutDesktop?.windowAction('close'); }
  : null;

/** 1 on the 1280 px canvas; more in a browser window at the Ally's native 1920 px. */
export function handheldScale(width = window.innerWidth): number {
  return Math.max(1, width / CANVAS_WIDTH);
}

/** For sizes that layout code needs as a number: the desktop's, or the handheld one at the current scale. */
export function uiSize(desktop: number, handheld: number): number {
  return getUiMode() === 'handheld' ? Math.round(handheld * handheldScale()) : desktop;
}

/** Put the mode on <html> for handheld.css, and full screen on the desktop app's window. */
export function installUiMode(): void {
  const handheld = getUiMode() === 'handheld';
  void window.openChatCutDesktop?.windowAction(handheld ? 'enter-handheld' : 'leave-handheld');
  if (!handheld) return;
  const root = document.documentElement;
  root.dataset.ccUi = 'handheld';
  const applyScale = (): void => root.style.setProperty('--hh-scale', String(handheldScale()));
  applyScale();
  window.addEventListener('resize', applyScale);
}
