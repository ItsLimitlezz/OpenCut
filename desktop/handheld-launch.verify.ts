import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { BrowserWindow } from 'electron';
import { seedKeystore } from '../server/keystore.ts';
import { handheldPageUrl, resolveHandheldLaunch } from './handheld-launch.ts';
import { requestProfileScopedSingleInstanceLock } from './runtime-profile.ts';
import {
  applyResponsiveWindowScale,
  installResponsiveWindowScale,
  isHandheldWindow,
  resolveHandheldZoomFactor,
  setHandheldWindow,
  userUiScaleFor,
} from './window-scale.ts';

// ── Launch flag and Steam detection ──
{
  const handheld = (argv: string[], env: Record<string, string | undefined> = {}) =>
    resolveHandheldLaunch(argv, env).handheld;
  assert.equal(handheld(['/app/openchatcut']), false, 'an ordinary launch stays the desktop editor');
  assert.equal(handheld(['OpenChatCut.exe', '--handheld']), true);
  assert.equal(handheld(['openchatcut', '--handheld-notes']), false, 'only the exact flag counts');
  assert.equal(handheld(['openchatcut'], { SteamDeck: '1' }), true, 'started by Steam on a Steam Deck');
  assert.equal(handheld(['openchatcut'], { SteamGamepadUI: '1' }), true, 'started in Gaming Mode on another device');
  assert.equal(handheld(['openchatcut'], { SteamDeck: '0' }), false, 'SteamDeck=0 in the Steam launch options opts out');
}

// ── Page address ──
assert.equal(handheldPageUrl('http://127.0.0.1:41000/'), 'http://127.0.0.1:41000/?ui=handheld');
assert.equal(
  handheldPageUrl('http://127.0.0.1:41000/?ui=desktop#/editor/abc'),
  'http://127.0.0.1:41000/?ui=handheld#/editor/abc',
  'switching keeps the open project and overrides a desktop choice in the address',
);

// ── A 1280 CSS px canvas on every target ──
for (const [contentWidth, zoom, screen] of [
  [1920, 1.5, 'ROG Ally at 100%'],
  [1536, 1.2, 'ROG Ally at 125%'],
  [1280, 1, 'ROG Ally at 150% and Steam Deck'],
] as const) {
  assert.equal(resolveHandheldZoomFactor(contentWidth), zoom, screen);
  assert.equal(Math.round(contentWidth / resolveHandheldZoomFactor(contentWidth)), 1280, screen);
}
assert.equal(resolveHandheldZoomFactor(1920, 1.2), 1.5 * 1.2, 'the saved UI scale still applies on top');

// ── Window: full screen and zoom change together, and resizing keeps the mode ──
class FakeWindow {
  size: [number, number] = [1344, 896];
  fullScreen = false;
  zoom = 0;
  private readonly listeners: (() => void)[] = [];
  webContents = {
    isDestroyed: () => false,
    on: () => undefined,
    setZoomFactor: (zoom: number) => { this.zoom = zoom; },
  };
  isDestroyed(): boolean { return false; }
  getContentSize(): [number, number] { return this.size; }
  getSize(): [number, number] { return this.size; }
  setMinimumSize(): void {}
  on(_event: 'resize', listener: () => void): void { this.listeners.push(listener); }
  resize(size: [number, number]): void {
    this.size = size;
    for (const listener of this.listeners) listener();
  }
  setFullScreen(on: boolean): void {
    this.fullScreen = on;
    this.resize(on ? [1920, 1080] : [1344, 896]);
  }
}
{
  const fake = new FakeWindow();
  const win = fake as unknown as BrowserWindow;
  setHandheldWindow(win, true);
  assert.equal(fake.fullScreen, false, 'a window without the scale (the transcript window) never changes mode');

  installResponsiveWindowScale(win);
  setHandheldWindow(win, true);
  assert.equal(fake.fullScreen, true);
  assert.equal(fake.zoom, 1.5, 'no saved UI scale means exactly 1280 CSS px');
  assert.equal(userUiScaleFor(win), 1, 'the first Ctrl+Plus steps up from the size on screen, not from 0.8');
  fake.resize([1536, 864]);
  assert.equal(fake.zoom, 1.2, 'a resize must not bring the 1.1 desktop base back');
  applyResponsiveWindowScale(win);
  assert.equal(fake.zoom, 1.2);
  seedKeystore({ UI_SCALE: '1.25' });
  applyResponsiveWindowScale(win);
  assert.equal(fake.zoom, 1.5, 'the saved UI scale applies on top');

  seedKeystore({ UI_SCALE: '1' });
  setHandheldWindow(win, false);
  assert.equal(fake.fullScreen, false);
  assert.equal(fake.zoom, 1.1, 'leaving restores the desktop density');
  assert.equal(isHandheldWindow(win), false);

  fake.setFullScreen(true);
  setHandheldWindow(win, false);
  assert.equal(fake.fullScreen, true, 'a desktop page load keeps a full screen the user turned on');
}

// ── Wiring in the main process ──
{
  const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
  assert.match(main, /resolveHandheldLaunch\(process\.argv, process\.env\)/);
  assert.match(main, /const current = userUiScaleFor\(win\)/);
  // The running app cannot see that Steam started the second process, so that process says so.
  let sent: unknown;
  requestProfileScopedSingleInstanceLock({
    isPackaged: true,
    setPath: () => undefined,
    requestSingleInstanceLock: (launch) => { sent = launch; return false; },
  }, { mode: 'default' } as never, { handheld: true });
  assert.deepEqual(sent, { handheld: true });
  assert.match(main, /requestProfileScopedSingleInstanceLock\(app, runtimeProfile\(\), \{ handheld: handheldLaunch \}\)/);
  assert.match(main, /'second-instance', \(_event, _argv, _cwd, launch\) => \{\s*const handheld = \(launch as [^)]*\)\?\.handheld === true/);
  assert.match(main, /await firstLoad;\s*await win\.loadURL\(handheldPageUrl/,
    'a second launch during startup must not abort the first load, which would end the app');
  assert.match(main, /if \(handheld\) handheldSwitch \?\?= switchToHandheld\(mainWindow\)\.finally\(/,
    'a double tap must not abort its own switch and leave the handheld page in a desktop window');
}

console.log('handheld-launch.verify: launch detection, 1280px canvas and window mode OK');
