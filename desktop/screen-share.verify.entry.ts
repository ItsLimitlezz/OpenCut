// Runs inside Electron, started by screen-share.verify.ts.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { app, BrowserWindow, desktopCapturer, dialog, nativeImage, session, type DesktopCapturerSource, type WebFrameMain } from 'electron';
import { installCapturePermissions } from './capture-permissions.ts';
import { TrustedServers } from './server-trust.ts';
import { connectToServer } from './server-window.ts';
import { openSharePicker } from './share-picker.ts';
import { chooseShare } from './share-source.ts';

/** The id under which Chromium draws a test picture instead of a screen. */
const TEST_SCREEN = 'screen:-3:0';
const EVIL = '<img src=x onerror="document.title=\'broken\'"><b>bold</b>';
const step = (done: string) => console.log(`  ${done}`);

const picture = nativeImage.createFromBitmap(Buffer.alloc(64 * 36 * 4, 120), { width: 64, height: 36 });
const source = (id: string, name: string): DesktopCapturerSource => ({ id, name, thumbnail: picture, display_id: '', appIcon: id.startsWith('window') ? picture : null as never });
let sources: DesktopCapturerSource[] = [];
let listed = 0;

const visits: string[] = [];
const server = createServer((request, response) => {
  visits.push(request.url!);
  response.setHeader('content-type', 'text/html');
  const frames = request.url === '/' ? '<iframe src="/frame" allow="display-capture; camera; microphone"></iframe>' : '';
  response.end(`<!doctype html><title>OpenChatCut</title><p>editor</p><form hidden action="/login"></form>${frames}`);
});

async function until<T>(condition: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  for (const end = Date.now() + 25_000; Date.now() < end; await sleep(15)) {
    const value = await condition();
    if (value) return value;
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The kinds and labels of the tracks, or the name of the error. The stream stays in `stream`. */
const media = (frame: WebFrameMain, call: string): Promise<unknown> => Promise.race([
  frame.executeJavaScript(`navigator.mediaDevices.${call}.then((stream) => (window.stream = stream).getTracks().map(({ kind, label, readyState }) => kind + ' ' + label + ' ' + readyState), (error) => error.name)`, true),
  sleep(25_000, `no answer to ${call}`, { ref: false }),
]);
const SCREEN = 'getDisplayMedia({ video: true, audio: true })';
const CAMERA = 'getUserMedia({ video: true })';
const MICROPHONE = 'getUserMedia({ audio: true })';
/** How a page of Electron names a screen by itself. */
const BY_ITSELF = `getUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: '${TEST_SCREEN}' } } })`;
const stateOf = (win: BrowserWindow, name: string) => win.webContents.executeJavaScript(`navigator.permissions.query({ name: '${name}' }).then(({ state }) => state)`);

/** A controller for the picker. A press lasts until the page has looked at it, however slow the machine is. */
const PAD = `(() => {
  const idle = () => ({ index: 0, connected: true, axes: [0, 0, 0, 0], buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })) });
  const waiting = [];
  let now = idle();
  Navigator.prototype.getGamepads = () => { for (const done of waiting.splice(0)) done(); return [now]; };
  const looks = async (count) => { while (count--) await new Promise((resolve) => waiting.push(resolve)); };
  const brief = async (pad) => { now = pad; await looks(2); now = idle(); await looks(2); };
  window.press = (button) => { const pad = idle(); pad.buttons[button] = { pressed: true, value: 1 }; return brief(pad); };
  window.push = (...axes) => brief({ ...idle(), axes });
  dispatchEvent(new Event('gamepadconnected'));
  return looks(2);
})()`;

const pickerOf = (parent: BrowserWindow) => parent.getChildWindows()[0];
/** Its page has the list, and enough time has passed that a press counts. */
async function opened(parent: BrowserWindow, wait = 550) {
  const win = await until(() => pickerOf(parent), 'the picker');
  const run = <T>(code: string): Promise<T> => win.webContents.executeJavaScript(code) as Promise<T>;
  await until(() => run(`document.querySelector('.card') || document.getElementById('status').textContent.startsWith('No')`).then(Boolean), 'the list');
  await until(() => win.isVisible(), 'the picker to show');
  await sleep(wait);
  await run(`window.keysSeen = 0; addEventListener('keyup', () => { window.keysSeen += 1; }, true); 0`);
  const send = (keyCode: string) => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode === 'Enter') win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  };
  const seen = () => run<number>('window.keysSeen');
  // Chromium drops the keys that come before a page has painted.
  await until(async () => { send('Shift'); return (await seen()) > 0; }, 'the picker to take keys');
  await sleep(50);
  /** For what closes the window: then no result comes back. */
  const leave = (code: string): void => { void run(code).catch(() => undefined); };
  const press = async (keyCode: string) => {
    const before = await seen();
    send(keyCode);
    await until(() => win.isDestroyed() || Promise.race([seen().catch(() => Infinity), sleep(200, 0)]).then((count) => count > before), `${keyCode} to arrive`);
  };
  const focused = () => run<string>(`document.activeElement.textContent || document.activeElement.id || document.activeElement.type`);
  return { win, run, leave, press, focused, cards: () => run<string[]>(`[...document.querySelectorAll('.card')].map((card) => card.textContent)`) };
}

async function pickerLooks(parent: BrowserWindow): Promise<void> {
  const asked = media(parent.webContents.mainFrame, SCREEN);
  const { win, run, leave, cards } = await opened(parent);
  assert.deepEqual(await cards(), ['Entire screen', 'CTD Edit Studio', EVIL, 'Window without a title'], 'the windows of the app too, but not the picker');
  assert.equal(await run(`document.querySelectorAll('.name :is(b, [onerror])').length`), 0, 'a title is text');
  assert.equal(await run('document.title'), 'Choose what to share');
  assert.equal(await run(`document.getElementById('note').textContent`), 'CTD Edit Studio will see and can record what you choose.');
  assert.equal(await run(`document.getElementById('sound').hidden`), process.platform === 'linux', 'no switch for a sound that would not come');
  assert.equal(await run(`Math.min(...[...document.querySelectorAll('button, label:not([hidden])')].map((element) => element.getBoundingClientRect().height)) >= 44`), true, 'a finger hits everything');
  const { sandbox, contextIsolation, nodeIntegration } = (win.webContents as unknown as { getLastWebPreferences(): Record<string, unknown> }).getLastWebPreferences();
  assert.deepEqual({ sandbox, contextIsolation, nodeIntegration }, { sandbox: true, contextIsolation: true, nodeIntegration: false });
  assert.deepEqual(await run(`({ require: typeof require, app: typeof openChatCutDesktop, bridge: Object.keys(sharePicker).sort() })`),
    { require: 'undefined', app: 'undefined', bridge: ['cancel', 'choose', 'describe', 'list'] });
  assert.equal(await run(`(() => { const code = document.createElement('script'); code.textContent = 'window.ran = true'; document.body.append(code); return window.ran; })()`), undefined, 'the policy of the page stops code in it');
  const again = media(parent.webContents.mainFrame, SCREEN);
  await run(`sharePicker.choose('screen:7:0', true)`);
  await sleep(100);
  assert.equal(win.isDestroyed(), false, 'only what was offered can be chosen');
  assert.equal(parent.getChildWindows().length, 1, 'a second request waits for the first');
  leave(`document.getElementById('cancel').click()`);
  assert.equal(await asked, 'NotAllowedError');
  await until(() => win.isDestroyed(), 'the picker to close');
  await (await opened(parent, 0)).press('Escape');
  assert.equal(await again, 'NotAllowedError');
  step('shows screens and windows, their titles as text, and nothing of itself');
}

async function waysOut(parent: BrowserWindow, origin: string): Promise<void> {
  const page = parent.webContents;
  const ways: Record<string, (picker: Awaited<ReturnType<typeof opened>>) => unknown> = {
    Escape: ({ press }) => press('Escape'),
    'closing the picker': ({ win }) => win.close(),
    'a picker that crashes': ({ win }) => process.kill(win.webContents.getOSProcessId(), 'SIGKILL'),
  };
  for (const [way, take] of Object.entries(ways)) {
    const asked = media(page.mainFrame, SCREEN);
    await take(await opened(parent, 0));
    assert.equal(await asked, 'NotAllowedError', way);
  }
  void media(page.mainFrame, SCREEN).catch(() => undefined);
  const { win } = await opened(parent, 0);
  await parent.loadURL(`${origin}/`);
  await until(() => win.isDestroyed(), 'the picker to go with the page that asked');
  sources = [];
  const asked = media(page.mainFrame, SCREEN);
  const { run, press, focused } = await opened(parent, 0);
  assert.match(await run(`document.getElementById('status').textContent`), /^No screen or window/);
  assert.equal(await focused(), 'Cancel');
  await press('Enter');
  assert.equal(await asked, 'NotAllowedError');
  step('gives the page a NotAllowedError in every way out');
}

async function choosing(parent: BrowserWindow): Promise<void> {
  const frame = parent.webContents.mainFrame;
  const chosen = [`video ${TEST_SCREEN} live`];
  const seesPicture = () => frame.executeJavaScript(`(async () => {
    const video = Object.assign(document.createElement('video'), { srcObject: stream, muted: true });
    await video.play();
    const { displaySurface } = stream.getVideoTracks()[0].getSettings();
    for (const track of stream.getTracks()) track.stop();
    return [video.videoWidth > 0, displaySurface];
  })()`);

  let asked = media(frame, SCREEN);
  const mouse = await opened(parent);
  assert.equal(await mouse.run(`document.getElementById('share').disabled`), true, 'nothing is chosen for the person');
  mouse.leave(`document.querySelector('.card').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); document.getElementById('share').click()`);
  assert.deepEqual(await asked, chosen);
  assert.deepEqual(await seesPicture(), [true, 'monitor']);
  step('gives the page the stream of what was chosen');

  asked = media(frame, SCREEN);
  const hasty = await opened(parent);
  // The clock stands still, or a slow machine would not be too soon.
  await hasty.run('performance.now = () => 0; 0');
  await hasty.press('Enter');
  await hasty.press('Enter');
  await sleep(100);
  assert.equal(hasty.win.isDestroyed(), false, 'keys that were meant for the editor share nothing');
  await hasty.run('delete performance.now; 0');
  await hasty.press('Down');
  assert.equal(await hasty.focused(), 'CTD Edit Studio');
  await hasty.press('Right');
  assert.equal(await hasty.focused(), EVIL);
  await hasty.press('Down');
  assert.equal(await hasty.focused(), 'Share');
  await hasty.press('Left');
  assert.equal(await hasty.focused(), 'Cancel');
  await hasty.press('Up');
  await hasty.press('Up');
  assert.equal(await hasty.focused(), 'Entire screen');
  await hasty.press('Enter');
  assert.deepEqual(await asked, chosen);
  step('works with the keyboard, but not with keys that came too soon');

  asked = media(frame, SCREEN);
  const pad = await opened(parent);
  await pad.run(PAD);
  await pad.run('press(13)');
  assert.equal(await pad.focused(), 'CTD Edit Studio', 'the cross');
  await pad.run('push(0.9, 0, 0, 0)');
  assert.equal(await pad.focused(), EVIL, 'the left stick');
  await pad.run('push(0, -0.9, 0, 0)');
  assert.equal(await pad.focused(), 'Entire screen');
  await pad.run('press(0)');
  assert.equal(await pad.run(`document.querySelector('[aria-checked=true]').textContent`), 'Entire screen', 'A chooses');
  pad.leave('press(0)');
  assert.deepEqual(await asked, chosen, 'and A again shares');
  asked = media(frame, SCREEN);
  const back = await opened(parent, 0);
  await back.run(PAD);
  back.leave('press(1)');
  assert.equal(await asked, 'NotAllowedError', 'B cancels');
  step('works with a controller');

  for (const withSound of [true, false]) {
    const answer = openSharePicker(parent, { who: 'x', hasSound: true, signal: new AbortController().signal });
    const { run, leave } = await opened(parent);
    assert.equal(await run(`document.getElementById('sound').textContent`), 'Share the sound of the computer');
    leave(`${withSound ? '' : `document.querySelector('input').click();`} document.querySelector('.card').click(); document.getElementById('share').click()`);
    assert.deepEqual(await answer, { id: TEST_SCREEN, withSound });
  }
  const portal = async () => chooseShare(parent, 'portal', 'x', new AbortController().signal);
  assert.deepEqual(await portal(), { video: { id: TEST_SCREEN, name: TEST_SCREEN } });
  const list = desktopCapturer.getSources;
  desktopCapturer.getSources = async () => { throw new Error('Failed to get sources.'); };
  assert.equal(await portal(), null, 'the person has closed the window of the desktop');
  desktopCapturer.getSources = list;
  assert.equal(parent.getChildWindows().length, 0, 'which shows no window of ours');
  step('passes the sound on when it is wanted, and leaves the choice to the desktop on Wayland');
}

async function refusals(parent: BrowserWindow, origin: string, elsewhere: string): Promise<void> {
  const page = parent.webContents;
  const before = listed;
  const inside = page.mainFrame.frames[0]!;
  assert.equal(await media(inside, SCREEN), 'NotAllowedError', 'a frame, also of the same origin');
  assert.equal(await media(inside, CAMERA), 'NotAllowedError');
  await parent.loadURL(`${elsewhere}/`);
  for (const call of [SCREEN, CAMERA, MICROPHONE, BY_ITSELF]) assert.equal(await media(page.mainFrame, call), 'NotAllowedError', `${call} from another origin`);
  assert.equal(await stateOf(parent, 'camera'), 'denied');
  await parent.loadURL(`${origin}/`);
  assert.equal(listed, before, 'nobody has looked at the screens for them');
  assert.equal(parent.getChildWindows().length, 0);
  step('refuses frames and other origins without a question');
}

/** Whatever the person chooses, the page would get what it has named itself. */
async function namingAScreen(parent: BrowserWindow): Promise<void> {
  let end = '';
  parent.webContents.once('render-process-gone', (_event, { reason }) => { end = reason; });
  const reports = () => visits.filter((path) => path === '/got-the-screen' || path === '/refused');
  void parent.webContents.mainFrame.executeJavaScript(`navigator.mediaDevices.${BY_ITSELF}.then(() => fetch('/got-the-screen'), () => fetch('/refused'))`, true).catch(() => undefined);
  const { leave } = await opened(parent);
  assert.deepEqual(reports(), []);
  leave(`document.querySelector('.card').click(); document.getElementById('share').click()`);
  await until(() => end || reports().length, 'the end of the page');
  await sleep(300);
  assert.deepEqual([end, reports()], ['killed', []], 'it ends from outside and before it gets a picture');
}

async function appWindow(origin: string, elsewhere: string): Promise<BrowserWindow> {
  installCapturePermissions(session.defaultSession, { origin, others: () => true });
  const parent = new BrowserWindow({ width: 1280, height: 800, webPreferences: { backgroundThrottling: false } });
  await parent.loadURL(`${origin}/`);
  const own = [source(TEST_SCREEN, 'Screen 1'), source(parent.getMediaSourceId(), 'CTD Edit Studio'), source('window:900:0', EVIL), source('window:901:0', '')];
  desktopCapturer.getSources = async () => {
    listed += 1;
    // A real list has the picker in it.
    const picker = pickerOf(parent);
    return [...sources, ...(picker && sources.length ? [source(picker.getMediaSourceId().replace(/1$/, '0'), 'Choose what to share')] : [])];
  };

  assert.deepEqual(await media(parent.webContents.mainFrame, 'getUserMedia({ video: true, audio: true }).then((stream) => { for (const track of stream.getTracks()) track.stop(); return new MediaStream(); })'), []);
  assert.deepEqual([await stateOf(parent, 'camera'), await stateOf(parent, 'microphone'), await stateOf(parent, 'display-capture')], ['granted', 'granted', 'granted']);
  step('gives the editor the camera and the microphone without a question');
  sources = own;
  await pickerLooks(parent);
  await waysOut(parent, origin);
  sources = own;
  await choosing(parent);
  await refusals(parent, origin, elsewhere);
  await namingAScreen(parent);
  await parent.loadURL(`${origin}/`);
  step('ends a page that names a screen by itself');
  return parent;
}

async function serverWindow(parent: BrowserWindow, address: string): Promise<void> {
  const questions: Electron.MessageBoxOptions[] = [];
  let answer = 0;
  dialog.showMessageBox = (async (_win: BrowserWindow, options: Electron.MessageBoxOptions) => {
    questions.push(options);
    await sleep(50);
    return { response: answer, checkboxChecked: false };
  }) as typeof dialog.showMessageBox;
  const lost: unknown[] = [];
  const send = parent.webContents.send.bind(parent.webContents);
  parent.webContents.send = (channel, ...values) => { lost.push(...values); send(channel, ...values); };
  const servers = new TrustedServers(join(app.getPath('userData'), 'trusted-servers.json'));
  const connect = async (origin: string) => {
    assert.deepEqual(await connectToServer(parent, servers, origin), { state: 'opened', origin });
    return BrowserWindow.getAllWindows().find((win) => win !== parent)!;
  };

  // ── A no ──
  const second = createServer(server.listeners('request')[0] as never);
  const other = `http://127.0.0.1:${await listen(second)}`;
  let win = await connect(other);
  assert.equal(win.webContents.getBackgroundThrottling(), false, 'a recording goes on at full speed behind another window');
  assert.equal(await stateOf(win, 'camera'), 'denied');
  assert.equal(await media(win.webContents.mainFrame.frames[0]!, CAMERA), 'NotAllowedError');
  assert.equal(questions.length, 0, 'a frame is refused without a question');
  assert.deepEqual(await Promise.all([media(win.webContents.mainFrame, CAMERA), media(win.webContents.mainFrame, CAMERA)]), ['NotAllowedError', 'NotAllowedError']);
  assert.equal(await media(win.webContents.mainFrame, 'getUserMedia({ video: true, audio: true })'), 'NotAllowedError');
  assert.deepEqual(questions.map(({ message }) => message), [`${new URL(other).host} wants to use the camera`], 'one question');
  assert.match(String(await media(win.webContents.mainFrame, MICROPHONE)), /^audio .* live$/, 'the microphone as before');
  win.close();
  await until(() => win.isDestroyed(), 'the window to close');
  win = await connect(other);
  assert.equal(await media(win.webContents.mainFrame, CAMERA), 'NotAllowedError');
  assert.equal(questions.length, 1, 'the answer lasts longer than the window');
  win.close();
  await until(() => win.isDestroyed(), 'the window to close');
  second.close();
  second.closeAllConnections();
  step('keeps the camera from a server after a no');

  // ── A yes, for another server ──
  answer = 1;
  win = await connect(address);
  assert.match(String(await media(win.webContents.mainFrame, CAMERA)), /^video .* live$/);
  assert.equal(await stateOf(win, 'camera'), 'granted');
  assert.match(String(await win.webContents.executeJavaScript(`navigator.mediaDevices.enumerateDevices().then((all) => all.find(({ kind }) => kind === 'videoinput').label)`)), /fake/i);
  assert.match(String(await media(win.webContents.mainFrame, CAMERA)), /^video/);
  assert.equal(questions.length, 2, 'asks each server once');
  step('gives a server the camera after a yes');

  const asked = media(win.webContents.mainFrame, SCREEN);
  const { run, leave } = await opened(win);
  assert.equal(await run(`document.getElementById('note').textContent`), `${new URL(address).host} will see and can record what you choose.`);
  leave(`document.querySelector('.card').click(); document.getElementById('share').click()`);
  assert.deepEqual(await asked, [`video ${TEST_SCREEN} live`]);
  assert.equal(await media(win.webContents.mainFrame.frames[0]!, SCREEN), 'NotAllowedError');
  step('gives a server the screen that was chosen, and says who asks');

  await namingAScreen(win);
  await until(() => win.isDestroyed(), 'the window of that server to go');
  assert.deepEqual(lost, [{ origin: address, state: 'stopped' }]);
  win = await connect(address);
  void media(win.webContents.mainFrame, SCREEN).catch(() => undefined);
  const last = await opened(win, 0);
  win.destroy();
  await until(() => last.win.isDestroyed(), 'the picker to go with its window');
  step('closes the window of a server that names a screen by itself');
}

/** The rule against such pages needs this of Electron: on macOS the option is all that shows a real getDisplayMedia. */
async function optionIsReadForEveryRequest(origin: string): Promise<void> {
  const own = session.fromPartition('option');
  let reads = 0;
  own.setDisplayMediaRequestHandler((_request, callback) => callback({ video: { id: TEST_SCREEN, name: 'x' } }), { get useSystemPicker() { reads += 1; return false; } });
  assert.equal(reads, 0);
  let during = 0;
  own.setPermissionRequestHandler((_contents, _permission, answer) => { answer(true); during = reads; });
  const win = new BrowserWindow({ webPreferences: { session: own } });
  await win.loadURL(`${origin}/frame`);
  for (const count of [1, 2]) {
    assert.deepEqual(await media(win.webContents.mainFrame, SCREEN), [`video x live`]);
    assert.deepEqual([reads, during], [count, count]);
  }
  win.destroy();
}

const listen = (some: typeof server) => new Promise<number>((resolve) => {
  some.listen(0, '127.0.0.1', () => resolve((some.address() as AddressInfo).port));
});

async function main(): Promise<void> {
  await app.whenReady();
  const port = await listen(server);
  const parent = await appWindow(`http://127.0.0.1:${port}`, `http://localhost:${port}`);
  await optionIsReadForEveryRequest(`http://127.0.0.1:${port}`);
  await serverWindow(parent, `http://127.0.0.1:${port}`);
}

main().then(() => app.exit(0), (error: unknown) => {
  console.error(error);
  app.exit(1);
});
