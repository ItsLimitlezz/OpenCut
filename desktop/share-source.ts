// Lets the person choose a screen or a window, in the way of each system.
import { desktopCapturer, dialog, shell, systemPreferences, type BrowserWindow, type Streams } from 'electron';
import { APP_NAME } from '../shared/brand.ts';
import { dialogTitle } from './dialog-title.ts';
import { openSharePicker } from './share-picker.ts';
import { canShareSound, type ShareWay } from './share-rules.ts';

// The page sees the name as the label of the track. Chrome puts the id there too, and not the title of a window.
const streamsFor = (id: string, withSound = false): Streams => ({ video: { id, name: id }, ...(withSound && { audio: 'loopback' }) });

/** macOS records nothing before somebody has allowed it in the settings, and the app has to start again after that. */
async function macAllowsRecording(win: BrowserWindow): Promise<boolean> {
  if (systemPreferences.getMediaAccessStatus('screen') === 'granted') return true;
  // This puts the app on the list in the settings. The first time, macOS asks as well.
  await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => undefined);
  if (win.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: dialogTitle(`macOS 不允许 ${APP_NAME} 录制屏幕`, `macOS does not let ${APP_NAME} record the screen`),
    detail: dialogTitle(
      `请在“系统设置 > 隐私与安全性 > 屏幕录制”中允许 ${APP_NAME}，然后重新启动应用。`,
      `Allow ${APP_NAME} in System Settings > Privacy & Security > Screen Recording, then start the app again.`,
    ),
    buttons: [dialogTitle('打开系统设置', 'Open System Settings'), dialogTitle('取消', 'Cancel')],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  return false;
}

/** Null when the person does not want to share. With `system`, Electron brings the source by itself. */
export async function chooseShare(win: BrowserWindow, way: ShareWay, who: string, signal: AbortSignal): Promise<Streams | null> {
  if (way === 'system') return {};
  if (way === 'portal') {
    const [source] = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }).catch(() => []);
    return source ? streamsFor(source.id) : null;
  }
  if (process.platform === 'darwin' && !(await macAllowsRecording(win))) return null;
  if (signal.aborted) return null;
  const choice = await openSharePicker(win, { who, hasSound: canShareSound(process.platform, process.getSystemVersion()), signal });
  return choice && streamsFor(choice.id, choice.withSound);
}
