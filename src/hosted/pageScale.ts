// The size of the interface in the editor of a server, for each person and browser. CSS zoom would change what the
// browser says about positions but not what the code computes from them, so the timeline would miss the mouse. The
// page therefore shows itself in a frame that is scaled as a whole. In there nobody notices: the window is just
// smaller or larger. The handheld layout fits itself to the screen and does without.
import { getUiMode } from '../handheld/uiMode';
import { hostedPage } from './hostedMode';
import { reloadPage } from './newBuild';

const STORAGE_KEY = 'cc.interfaceScale';
const FRAME_ID = 'cc-scaled-page';
/** Only so that the address differs. Browsers do not load a page into itself. */
const FRAME_PARAM = 'framed';
export const PAGE_SCALES = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;

export function pageScale(): number {
  const saved = Number(localStorage.getItem(STORAGE_KEY));
  return PAGE_SCALES.find((scale) => scale === saved) ?? 1;
}

const isInFrame = (): boolean => window.frameElement?.id === FRAME_ID;

/** The page around the frame follows at once. Without a frame yet, the page has to begin again. */
export async function setPageScale(scale: number): Promise<void> {
  localStorage.setItem(STORAGE_KEY, String(scale));
  if (!isInFrame()) await reloadPage();
}

function addressOf(frame: Window): string {
  const url = new URL(frame.location.href);
  url.searchParams.delete(FRAME_PARAM);
  return url.href;
}

function showFrame(): void {
  const frame = document.createElement('iframe');
  frame.id = FRAME_ID;
  frame.allow = 'fullscreen';
  const applyScale = (): void => {
    const scale = pageScale();
    Object.assign(frame.style, {
      position: 'fixed', inset: '0', border: '0', transformOrigin: '0 0', transform: `scale(${scale})`,
      width: `calc(100vw / ${scale})`, height: `calc(100vh / ${scale})`,
    });
  };
  // This address stays that of the frame: for a reload, a bookmark and whoever copies it.
  const mirror = (): void => {
    const address = addressOf(frame.contentWindow!);
    if (address !== window.location.href) window.history.replaceState(null, '', address);
  };
  frame.addEventListener('load', () => {
    try {
      mirror();
    } catch {
      // Not our page: the login page and the messages of the browser are not shown in a frame.
      window.location.reload();
      return;
    }
    frame.contentWindow!.addEventListener('hashchange', mirror);
    frame.contentWindow!.focus();
  });
  window.addEventListener('hashchange', () => { frame.contentWindow!.location.hash = window.location.hash; });
  window.addEventListener('storage', applyScale);
  window.addEventListener('focus', () => frame.contentWindow?.focus());
  applyScale();
  const url = new URL(window.location.href);
  url.searchParams.set(FRAME_PARAM, '1');
  frame.src = url.href;
  document.body.append(frame);
}

/** Whether this window shows the editor in a frame instead of being it. */
export function isScaledPage(): boolean {
  if (!hostedPage()) return false;
  const needsFrame = getUiMode() === 'desktop' && pageScale() !== 1;
  if (isInFrame() === needsFrame) return false;
  if (needsFrame) {
    showFrame();
  } else {
    // The other layout or the normal size was chosen meanwhile.
    window.parent.history.replaceState(null, '', addressOf(window));
    window.parent.location.reload();
  }
  return true;
}
