// What to record, and which devices. Kept in this browser, because other computers have other devices.

export interface RecordSettings {
  readonly screen: boolean;
  readonly camera: boolean;
  readonly microphone: boolean;
  /** What the computer plays, together with the screen. Not every browser can share that. */
  readonly computerSound: boolean;
  readonly cameraId?: string;
  readonly microphoneId?: string;
  readonly countdown: boolean;
}

/** One file of a recording. `voice` is a microphone without a picture. */
export type RecordedRole = 'screen' | 'camera' | 'voice';

export const FIRST_SETTINGS: RecordSettings = {
  screen: false, camera: false, microphone: true, computerSound: false, countdown: true,
};

const isSettings = (value: unknown): value is Partial<RecordSettings> => !!value && typeof value === 'object';

export function readSettings(value: unknown): RecordSettings {
  if (!isSettings(value)) return FIRST_SETTINGS;
  const flag = (name: 'screen' | 'camera' | 'microphone' | 'computerSound' | 'countdown') => (
    typeof value[name] === 'boolean' ? value[name] : FIRST_SETTINGS[name]);
  const id = (name: 'cameraId' | 'microphoneId') => (typeof value[name] === 'string' ? value[name] : undefined);
  return {
    screen: flag('screen'), camera: flag('camera'), microphone: flag('microphone'),
    computerSound: flag('computerSound'), countdown: flag('countdown'),
    cameraId: id('cameraId'), microphoneId: id('microphoneId'),
  };
}

const STORED = 'cc.recording';

export function loadSettings(): RecordSettings {
  try { return readSettings(JSON.parse(localStorage.getItem(STORED) ?? 'null')); } catch { return FIRST_SETTINGS; }
}

export function saveSettings(settings: RecordSettings): void {
  try { localStorage.setItem(STORED, JSON.stringify(settings)); } catch { /* Then the next recording starts with the usual choices. */ }
}
