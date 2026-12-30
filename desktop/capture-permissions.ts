// Recording the screen, the camera and the microphone, for the pages of one session. The pages use the functions of a
// browser and need nothing of their own for the desktop. What a browser asks the person, the main process asks here.
import { BrowserWindow, dialog, systemPreferences, type Session, type Streams, type WebContents } from 'electron';
import { APP_NAME } from '../shared/brand.ts';
import { dialogTitle } from './dialog-title.ts';
import { shareWay } from './share-rules.ts';
import { chooseShare } from './share-source.ts';

interface CapturePermissions {
  /** The only origin that may record. */
  readonly origin: string;
  /** Its name when it is not the app itself. Then the person is asked before it sees the camera. */
  readonly stranger?: string;
  /** Every permission that has nothing to do with recording. */
  readonly others: (permission: string, from: string) => boolean;
}

/** What the person answered about the camera, by origin, until the app ends. */
const cameraAnswers = new Map<string, Promise<boolean>>();
const camerasAllowed = new Set<string>();

function mayUseCamera(contents: WebContents, origin: string, stranger: string): Promise<boolean> {
  const known = cameraAnswers.get(origin);
  if (known) return known;
  const ask = async (): Promise<boolean> => {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win) return false;
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      message: dialogTitle(`${stranger} 想使用摄像头`, `${stranger} wants to use the camera`),
      detail: dialogTitle(`你的回答在退出 ${APP_NAME} 之前一直有效。`, `Your answer counts until you quit ${APP_NAME}.`),
      buttons: [dialogTitle('不允许', 'Do not allow'), dialogTitle('允许', 'Allow')],
      defaultId: 0,
      cancelId: 0,
    });
    // The window went away under the question, so nobody has answered it.
    if (win.isDestroyed()) cameraAnswers.delete(origin);
    else if (response === 1) camerasAllowed.add(origin);
    return camerasAllowed.has(origin);
  };
  const answer = ask();
  cameraAnswers.set(origin, answer);
  answer.catch(() => cameraAnswers.delete(origin));
  return answer;
}

/** macOS asks the person once for the whole app, and refuses by itself after a no. */
const systemAllows = (device: 'camera' | 'microphone'): boolean | Promise<boolean> => (
  process.platform !== 'darwin' || systemPreferences.askForMediaAccess(device));

/**
 * Ends the process of a page from outside, within milliseconds. forcefullyCrashRenderer() only asks the page to end
 * itself: on Linux that took half a minute when the computer was busy, and the page would have the screen meanwhile.
 */
function endPage(contents: WebContents): void {
  // 0 says that it has ended already. For the system it would mean this process and its children.
  const pid = contents.getOSProcessId();
  if (pid <= 0) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    console.error('[desktop] a page could not be ended from outside:', error);
    contents.forcefullyCrashRenderer();
  }
}

export function installCapturePermissions(ses: Session, { origin, stranger, others }: CapturePermissions): void {
  const way = shareWay(process.platform, process.getSystemVersion(), process.env);
  const isOwn = (url: string): boolean => URL.parse(url)?.origin === origin;
  const sharing = new WeakSet<WebContents>();

  /** What the person has just chosen. It is here only while the request that they were asked about is answered. */
  let granted: Streams | undefined;
  const take = (): Streams | undefined => {
    const streams = granted;
    granted = undefined;
    return streams;
  };

  /**
   * The person chooses before the request is answered: this way a no is the NotAllowedError of a browser.
   *
   * Electron asks in the same words for getUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop' } } }), with
   * which a page names a screen by itself. Only a real getDisplayMedia comes for the choice, and it does so while it
   * is being answered. If nobody came, the page has got a screen that nobody chose, and its process ends at once.
   */
  const answerShare = async (contents: WebContents, answer: (isAllowed: boolean) => void): Promise<void> => {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win || sharing.has(contents)) return answer(false);
    sharing.add(contents);
    const gone = new AbortController();
    const leave = () => gone.abort();
    const ends = ['did-navigate', 'render-process-gone', 'destroyed'] as const;
    for (const end of ends) contents.once(end as 'destroyed', leave);
    const streams = await chooseShare(win, way, stranger ?? APP_NAME, gone.signal).catch((error: unknown) => {
      console.error('[desktop] choosing what to share failed:', error);
      return null;
    });
    for (const end of ends) contents.off(end as 'destroyed', leave);
    sharing.delete(contents);
    if (!streams || gone.signal.aborted) return answer(false);
    granted = streams;
    answer(true);
    if (!take()) return;
    console.error(`[desktop] ${origin} tried to record the screen without a choice of the person`);
    endPage(contents);
  };

  ses.setDisplayMediaRequestHandler((_request, callback) => callback(take() ?? null as unknown as Streams), {
    // Read for every request. With `true` Electron brings the picker of macOS and never calls the function above.
    get useSystemPicker() { return way === 'system' && take() !== undefined; },
  });

  ses.setPermissionCheckHandler((_contents, permission, from, { mediaType, isMainFrame }) => {
    // Missing in the types of Electron. The window with the choice is the real question, so nothing is refused yet.
    if (permission as string === 'display-capture') return isMainFrame && isOwn(from);
    if (permission !== 'media') return others(permission, from);
    if (!isOwn(from)) return false;
    if (mediaType === 'video') return isMainFrame && (stranger === undefined || camerasAllowed.has(origin));
    return mediaType === 'audio' || stranger === undefined;
  });

  ses.setPermissionRequestHandler((contents, permission, answer, details) => {
    if (permission !== 'media') return answer(others(permission, details.requestingUrl));
    if (!isOwn(details.requestingUrl)) return answer(false);
    const media = ('mediaTypes' in details && details.mediaTypes) || [];
    // Neither a camera nor a microphone: this is about the screen.
    if (media.length === 0) return details.isMainFrame ? void answerShare(contents, answer) : answer(false);
    const mayRecord = async (): Promise<boolean> => {
      if (media.includes('video')) {
        if (!details.isMainFrame) return false;
        if (stranger !== undefined && !(await mayUseCamera(contents, origin, stranger))) return false;
        if (!(await systemAllows('camera'))) return false;
      }
      return !media.includes('audio') || systemAllows('microphone');
    };
    mayRecord().then(answer, (error: unknown) => {
      console.error('[desktop] a request to record failed:', error);
      answer(false);
    });
  });
}
