// What each system offers for recording the screen, and what a package needs for it. No Electron.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canShareSound, shareWay } from './share-rules.ts';

// ── Who shows the choice ──
const WAYLAND = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0' };
assert.equal(shareWay('darwin', '15.0', {}), 'system');
assert.equal(shareWay('darwin', '26.1.0', {}), 'system');
assert.equal(shareWay('darwin', '14.7.2', {}), 'picker');
assert.equal(shareWay('linux', '6.8.0', WAYLAND), 'portal', 'the desktop shows its own window, so there must be no second one');
assert.equal(shareWay('linux', '6.8.0', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), 'picker');
assert.equal(shareWay('linux', '6.8.0', { XDG_SESSION_TYPE: 'wayland' }), 'picker', 'WebRTC goes through X11 then');
assert.equal(shareWay('win32', '10.0.26100', WAYLAND), 'picker');

// ── The switch for the sound is there only where it does something ──
assert.equal(canShareSound('win32', '10.0.19045'), true);
assert.equal(canShareSound('linux', '6.8.0'), false);
for (const [version, can] of [['13.6', false], ['14.1.2', false], ['14.2', true], ['14.7.2', true]] as const) {
  assert.equal(canShareSound('darwin', version), can, `macOS ${version}`);
}

// ── The package ──
interface BuilderConfig { files: string[]; mac: { entitlements: string; entitlementsInherit: string; extendInfo: Record<string, string> } }
const { default: config } = await import(new URL('../config/electron-builder.config.mjs', import.meta.url).href) as { default: BuilderConfig };
const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> };
assert.match(scripts['desktop:build:main']!, /&& npm run desktop:build:share-picker$/, 'every build of the app has the picker');
for (const file of ['page.html', 'page.css', 'page.js', 'preload.cjs']) {
  assert.ok(config.files.includes(`desktop-dist/share-picker/${file}`), `packages must ship ${file} of the picker`);
}
for (const plist of [config.mac.entitlements, config.mac.entitlementsInherit]) {
  const text = readFileSync(new URL(`../${plist}`, import.meta.url), 'utf8');
  for (const device of ['camera', 'audio-input']) {
    assert.match(text, new RegExp(`<key>com\\.apple\\.security\\.device\\.${device}</key>\\s*<true/>`));
  }
}
for (const name of ['NSCameraUsageDescription', 'NSMicrophoneUsageDescription', 'NSAudioCaptureUsageDescription']) {
  assert.ok(config.mac.extendInfo[name], `macOS ends the app, or gives it silence, without ${name}`);
}

// ── The editor and the window of a server both have the rules ──
const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
assert.match(main, /installCapturePermissions\(session\.defaultSession, \{\s*origin,/);
assert.ok(main.indexOf('installCapturePermissions(session') < main.indexOf('new BrowserWindow({\n    ...initialBounds'), 'before a page can ask');

console.log('screen-share-rules.verify: the choice, the sound and the package of each system OK');
