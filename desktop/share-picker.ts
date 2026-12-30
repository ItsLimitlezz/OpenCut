// "Choose what to share": the window of the app itself in which the person picks a screen or a window. The page that
// asked learns nothing of the list, and gets only what was chosen.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, desktopCapturer, screen, session, type DesktopCapturerSource, type NativeImage, type Session } from 'electron';
import { dialogTitle } from './dialog-title.ts';
import { PICKER_CHANNELS, type PickerView, type ShareItem } from './share-picker/contract.ts';

/** npm run desktop:build:share-picker puts the page beside the bundle of the main process. */
const PAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'share-picker');
const SIZE = { width: 820, height: 640 };
const EDGE = 40;
const PICTURE_SIZE = { width: 480, height: 270 };
const ICON_HEIGHT = 48;

export interface ShareChoice {
  readonly id: string;
  readonly withSound: boolean;
}

interface PickerOptions {
  /** Who will see it: the app, or the server whose page asks. */
  readonly who: string;
  readonly hasSound: boolean;
  /** The page that asked is gone. */
  readonly signal: AbortSignal;
}

function viewFor({ who, hasSound }: PickerOptions): PickerView {
  return {
    lang: dialogTitle('zh', 'en'),
    texts: {
      title: dialogTitle('选择要共享的内容', 'Choose what to share'),
      note: dialogTitle(`${who} 将能看到并录制你选择的内容。`, `${who} will see and can record what you choose.`),
      searching: dialogTitle('正在查找屏幕和窗口…', 'Looking for screens and windows…'),
      nothing: dialogTitle('没有找到可以共享的屏幕或窗口。', 'No screen or window was found that can be shared.'),
      screens: dialogTitle('整个屏幕', 'Entire screen'),
      windows: dialogTitle('窗口', 'Window'),
      sound: dialogTitle('共享电脑的声音', 'Share the sound of the computer'),
      share: dialogTitle('共享', 'Share'),
      cancel: dialogTitle('取消', 'Cancel'),
    },
    hasSound,
  };
}

const pictureOf = (image: NativeImage): string | null => (
  image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(80).toString('base64')}`);
const iconOf = (image: NativeImage | null): string | null => (
  !image || image.isEmpty() ? null : image.resize({ height: ICON_HEIGHT }).toDataURL());

/** `window:<number>:<own process>`: only the number is the same for everybody who asks. */
const numberOf = (sourceId: string): string => sourceId.split(':')[1]!;

function itemsFrom(sources: readonly DesktopCapturerSource[]): ShareItem[] {
  const screens = sources.filter(({ id }) => id.startsWith('screen:'));
  return sources.map((source) => {
    const isScreen = source.id.startsWith('screen:');
    const title = isScreen
      ? screens.length === 1 ? dialogTitle('整个屏幕', 'Entire screen') : dialogTitle('屏幕', 'Screen') + ` ${screens.indexOf(source) + 1}`
      : source.name || dialogTitle('无标题窗口', 'Window without a title');
    return { id: source.id, kind: isScreen ? 'screen' : 'window', title, picture: pictureOf(source.thumbnail), icon: iconOf(source.appIcon) };
  });
}

/** Apart from the pages of the app and of servers, and without any permission. */
function pickerSession(): Session {
  const own = session.fromPartition('openchatcut share picker');
  own.setPermissionCheckHandler(() => false);
  own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  return own;
}

/** Null when the person cancels, closes the window, or the page that asked goes away. */
export function openSharePicker(parent: BrowserWindow, options: PickerOptions): Promise<ShareChoice | null> {
  const { workArea } = screen.getDisplayMatching(parent.getBounds());
  const picker = new BrowserWindow({
    parent,
    modal: true,
    show: false,
    width: Math.min(SIZE.width, workArea.width - EDGE),
    height: Math.min(SIZE.height, workArea.height - EDGE),
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#141619',
    title: viewFor(options).texts.title,
    webPreferences: {
      session: pickerSession(),
      preload: join(PAGE_DIR, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  picker.removeMenu();
  const page = picker.webContents;
  page.on('will-navigate', (event) => event.preventDefault());
  page.setWindowOpenHandler(() => ({ action: 'deny' }));

  return new Promise((resolve) => {
    let choice: ShareChoice | null = null;
    let offered: ReadonlySet<string> = new Set();
    const close = () => { if (!picker.isDestroyed()) picker.close(); };
    // These channels belong to this one page. Nobody else can speak on them.
    page.ipc.handle(PICKER_CHANNELS.describe, () => viewFor(options));
    page.ipc.handle(PICKER_CHANNELS.list, async (): Promise<ShareItem[]> => {
      const own = numberOf(picker.getMediaSourceId());
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: PICTURE_SIZE, fetchWindowIcons: true })
        .catch((error: unknown) => {
          console.error('[desktop] screens and windows cannot be listed:', error);
          return [];
        });
      const items = itemsFrom(sources.filter(({ id }) => !(id.startsWith('window:') && numberOf(id) === own)));
      offered = new Set(items.map(({ id }) => id));
      return items;
    });
    page.ipc.on(PICKER_CHANNELS.choose, (_event, id: unknown, withSound: unknown) => {
      if (typeof id !== 'string' || !offered.has(id)) return;
      choice = { id, withSound: options.hasSound && withSound === true };
      close();
    });
    page.ipc.on(PICKER_CHANNELS.cancel, close);
    page.once('render-process-gone', close);
    parent.once('closed', close);
    options.signal.addEventListener('abort', close);
    picker.once('ready-to-show', () => picker.show());
    picker.once('closed', () => {
      parent.off('closed', close);
      options.signal.removeEventListener('abort', close);
      resolve(options.signal.aborted ? null : choice);
    });
    picker.loadFile(join(PAGE_DIR, 'page.html')).catch((error: unknown) => {
      if (!picker.isDestroyed()) console.error('[desktop] the share picker cannot be shown:', error);
      close();
    });
  });
}
