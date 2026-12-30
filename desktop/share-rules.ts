// What each system offers for sharing a screen. Without Electron, so that every system can be checked on one.

/** `system`: Electron opens the picker of macOS. `portal`: listing the sources opens the one of a Wayland desktop. */
export type ShareWay = 'system' | 'portal' | 'picker';

export function shareWay(platform: NodeJS.Platform, version: string, env: Readonly<Record<string, string | undefined>>): ShareWay {
  if (platform === 'darwin' && Number.parseInt(version, 10) >= 15) return 'system';
  // WebRTC decides by the same two variables, also for an app that runs on XWayland.
  if (platform === 'linux' && env.XDG_SESSION_TYPE?.startsWith('wayland') && env.WAYLAND_DISPLAY) return 'portal';
  return 'picker';
}

/**
 * Whether `audio: 'loopback'` brings the sound of the computer. Electron has nothing for Linux. On macOS its way
 * needs 14.2, and before that it gives a silent track without saying so.
 */
export function canShareSound(platform: NodeJS.Platform, version: string): boolean {
  if (platform !== 'darwin') return platform === 'win32';
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 14 || (major === 14 && minor >= 2);
}
