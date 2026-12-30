// Asking the browser for the screen, the camera and the microphone.
import { t } from '../i18n/locale';
import type { RecordSettings } from './settings';

export interface Sources {
  readonly screen?: MediaStream;
  readonly camera?: MediaStream;
  readonly microphone?: MediaStream;
}
export type SourceName = keyof Sources;

/** Why a source cannot be used, in words for the person. */
export class SourceError extends Error {
  readonly source: SourceName;
  /** The person closed the browser's window that asks what to share. */
  readonly isCancelled: boolean;
  constructor(source: SourceName, message: string, isCancelled = false) {
    super(message);
    this.source = source;
    this.isCancelled = isCancelled;
  }
}

/** Browsers offer no devices to pages that came over plain http, unless they are on this computer. */
export const canRecord = (): boolean => typeof MediaRecorder !== 'undefined' && !!globalThis.navigator?.mediaDevices?.getUserMedia;
/** Phones and tablets cannot share their screen. */
export const canRecordScreen = (): boolean => canRecord() && 'getDisplayMedia' in navigator.mediaDevices;

const DENIED: Record<SourceName, () => string> = {
  screen: () => t('没有录制屏幕的权限。请在浏览器和系统设置中允许屏幕录制。'),
  camera: () => t('没有使用摄像头的权限。请在浏览器和系统设置中允许访问摄像头。'),
  microphone: () => t('没有使用麦克风的权限。请在浏览器和系统设置中允许访问麦克风。'),
};
const MISSING: Record<SourceName, () => string> = {
  screen: () => t('没有可以录制的屏幕。'),
  camera: () => t('没有找到摄像头。'),
  microphone: () => t('没有找到麦克风。'),
};
const BUSY: Record<SourceName, () => string> = {
  screen: () => t('无法录制屏幕。请再试一次。'),
  camera: () => t('无法打开摄像头。它可能正被其他程序使用。'),
  microphone: () => t('无法打开麦克风。它可能正被其他程序使用。'),
};

async function opened(source: SourceName, ask: () => Promise<MediaStream>): Promise<MediaStream> {
  try {
    return await ask();
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      // For the screen this is also what a closed window looks like. A system that forbids it says so in the message.
      const isCancelled = source === 'screen' && !/system|denied by/i.test(error instanceof Error ? error.message : '');
      throw new SourceError(source, DENIED[source](), isCancelled);
    }
    throw new SourceError(source, (name === 'NotFoundError' ? MISSING : BUSY)[source]());
  }
}

const preferred = (id: string | undefined) => (id ? { deviceId: { ideal: id } } : {});

/** What Chrome and Edge can do beyond the standard. */
const inChrome = (computerSound: boolean) => ({ systemAudio: computerSound ? 'include' : 'exclude', surfaceSwitching: 'include' });

/** Call this first after a click: browsers refuse it a moment later. */
export const openScreen = ({ computerSound }: Pick<RecordSettings, 'computerSound'>): Promise<MediaStream> => (
  opened('screen', () => navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30, max: 30 }, width: { max: 2560 }, height: { max: 1600 } },
    // Sound for people, not for calls: nothing is taken out of it.
    audio: computerSound ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
    ...inChrome(computerSound),
  })));

export const openCamera = (id?: string): Promise<MediaStream> => (
  opened('camera', () => navigator.mediaDevices.getUserMedia({
    video: { ...preferred(id), width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
  })));

export const openMicrophone = (id?: string): Promise<MediaStream> => (
  opened('microphone', () => navigator.mediaDevices.getUserMedia({ audio: { ...preferred(id) } })));

export const stopStream = (stream: MediaStream | undefined): void => { stream?.getTracks().forEach((track) => track.stop()); };
export const stopSources = (sources: Sources): void => { Object.values(sources).forEach(stopStream); };

export interface Device { readonly id: string; readonly label: string }

/** Their names are only known after the person allowed one of them. */
export async function listDevices(kind: 'videoinput' | 'audioinput'): Promise<Device[]> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return devices.filter((device) => device.kind === kind && device.deviceId && device.label)
    .map(({ deviceId, label }) => ({ id: deviceId, label }));
}
