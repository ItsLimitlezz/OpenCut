// The pages before the editor on a handheld: a real `occ serve`, the built page and real accounts. Each way
// in is used alone: a controller, a finger, a keyboard, and a browser without JavaScript.
import '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openTestBrowser, until } from '../../src/hosted/testBrowser.ts';
import { openAccounts } from './accounts.ts';
import { typeWithPad, wayToKey } from './login-pad.verify-support.ts';
import { startWebService } from './test-service.ts';

// A capital letter, a space, a sign and an accent, each of which needs another part of the keyboard.
const PASSWORD = 'Blue tram & él';
/** For a folder with pictures of every step. */
const SHOTS = process.env.LOGIN_PAD_SHOTS;

const { origin: ORIGIN, launcher, stop } = await startWebService({ canExport: false });

// ── the browser ─────────────────────────────────────────────────────────────

interface FakePad { press(name: string): Promise<void>; hold(...names: string[]): Promise<void>; push(x: number, y: number): Promise<void> }
declare global {
  interface Window { fakePad: FakePad; violations: string[] }
}

/** A controller that the page reads. A press lasts exactly one look at it, so that a busy machine cannot make a long one of it. */
const FAKE_PAD = `
  const names = ['a', 'b', 'x', 'y', 'lb', 'rb', 'lt', 'rt', 'view', 'menu', 'ls', 'rs', 'up', 'down', 'left', 'right'];
  const pad = { connected: true, axes: [0, 0, 0, 0], buttons: [] };
  const looks = [];
  let isThere = false;
  navigator.getGamepads = () => {
    looks.splice(0).forEach((done) => done());
    return isThere ? [{ ...pad }] : [];
  };
  // As in a browser, the page knows of no controller before somebody presses something.
  const set = (change) => {
    Object.assign(pad, change);
    if (!isThere) {
      isThere = true;
      dispatchEvent(new Event('gamepadconnected'));
    }
    return new Promise((done) => { looks.push(done); });
  };
  window.fakePad = {
    hold: (...held) => set({ buttons: names.map((name) => ({ pressed: held.includes(name) })) }),
    press: async (name) => { await fakePad.hold(name); await fakePad.hold(); },
    push: async (x, y) => { await set({ axes: [x, y, 0, 0] }); await set({ axes: [0, 0, 0, 0] }); },
  };
  window.violations = [];
  addEventListener('securitypolicyviolation', (event) => violations.push(event.violatedDirective + ' ' + event.sample));`;

const browser = await openTestBrowser(launcher, ORIGIN);
const page = await browser.newWindow();
await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `{${FAKE_PAD}}` });

const resize = (width: number, height: number) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
let shot = 0;
async function shoot(name: string): Promise<void> {
  if (!SHOTS) return;
  const { data } = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, `${String(shot += 1).padStart(2, '0')}-${name}.png`), Buffer.from(data, 'base64'));
}
const press = async (...names: string[]) => {
  for (const name of names) await page.run((button) => window.fakePad.press(button), name).catch(() => undefined); // It may have left the page.
};
const focused = () => page.run(() => { const { id, tagName } = document.activeElement!; return id || tagName; });
const value = (id: string) => page.run((name) => (document.getElementById(name) as HTMLInputElement).value, id);
const isTyping = () => page.run(() => document.querySelector<HTMLElement>('#osk')?.hidden === false);
const arrives = (path: string) => until(
  () => page.run((expected) => document.readyState === 'complete' && location.pathname + location.search === expected, path).catch(() => false),
  async () => `Not at ${path}, but at ${await page.run(() => location.href.split('#')[0])} with:\n${await page.text()}`);
async function opensHandheld(): Promise<void> {
  await arrives('/?ui=handheld');
  await until(() => page.run(() => document.documentElement.dataset.ccUi === 'handheld'), () => 'This is not the layout for a handheld.');
  await page.shows('New Project');
}
/** Everything fits, and neither the keyboard nor the end of the screen hides what is chosen. */
async function fits(name: string): Promise<void> {
  const problem = await page.run(() => {
    const { scrollWidth, clientWidth } = document.documentElement;
    if (scrollWidth > clientWidth) return `${scrollWidth} px wide`;
    const osk = document.querySelector('#osk:not([hidden])')?.getBoundingClientRect();
    const chosen = document.activeElement!.getBoundingClientRect();
    if (osk && (osk.left < 0 || osk.right > innerWidth || osk.bottom > innerHeight + 1)) return 'the keyboard is cut off';
    return chosen.top < 0 || chosen.bottom > (osk?.top ?? innerHeight) ? 'what is chosen is hidden' : '';
  });
  await shoot(name);
  assert.equal(problem, '', name);
}
const type = (text: string) => typeWithPad(text, (button) => press(button), (letter) => page.run(wayToKey, letter));
const forget = () => page.send('Network.clearBrowserCookies');
const respectsPolicy = async () => assert.deepEqual(await page.run(() => window.violations), []);

// ── a controller alone ──────────────────────────────────────────────────────

const accounts = openAccounts();
const { code } = accounts.addUser({ login: 'ana', isAdmin: true });
await resize(1280, 800);
await page.goto(`/invite?ui=handheld#ana.${code}`);
await press('a', 'a'); // The first one only shows the browser that there is a controller.
assert.equal(await focused(), 'password');
assert(await isTyping());
await fits('invitation-1280');
await type('short');
await press('menu');
await page.shows('The password must have');
await press('a', 'a');
await type(PASSWORD);
assert.equal(await value('password'), PASSWORD);
await press('b', 'down', 'a');
assert.equal(await page.run(() => (document.getElementById('password') as HTMLInputElement).type), 'text');
await fits('invitation-shown');
await respectsPolicy();
await press('down', 'a');
await opensHandheld();
await shoot('editor-1280');

// The end of a session sends her to the login from the editor, whose address the browser tells the server.
await page.run(() => { setTimeout(() => location.assign('/logout')); });
await arrives('/logout');
await fits('logout');
await press('down', 'a', 'a'); // Nothing is chosen at first.
await arrives('/login?ui=handheld');

for (const [width, height] of [[1920, 1080], [1280, 800], [844, 390], [390, 844]] as const) {
  await resize(width, height);
  await page.goto('/?ui=handheld');
  await arrives('/login?ui=handheld');
  await fits(`login-${width}`);
  assert.equal(await page.run(() => getComputedStyle(document.documentElement).fontSize), width === 1920 ? '24px' : '16px');
  await press('a', 'a');
  await fits(`login-name-${width}`);
  await press('b');
  assert.equal(await isTyping(), false);
  await page.run(() => window.fakePad.push(0, 1));
  assert.equal(await focused(), 'password', 'the stick moves too');
  await press('a');
  await fits(`login-password-${width}`);
}

// A wrong password, on the way to the right one. Menu is Enter, which leads to the field that is still empty.
await resize(1920, 1080);
await page.goto('/?ui=handheld');
await press('a', 'a');
await type('ann');
await press('lb', 'lb', 'rb', 'rb', 'x');
await type('a');
assert.equal(await value('login'), 'ana');
await page.run(() => { void window.fakePad.hold('x'); });
await until(async () => await value('login') === '', () => 'To hold the button does not go on deleting.');
await page.run(() => window.fakePad.hold());
await type('ana');
await press('menu');
assert.deepEqual([await focused(), await isTyping()], ['password', true]);
await type('wrong');
await press('menu');
await page.shows('The user name or the password is wrong.');
await fits('login-wrong');
assert.equal(await focused(), 'password');
await press('a', 'a');
await type(PASSWORD);
// Steam sends Enter with the same press. It must not log her in before she is done.
await page.run(() => { void window.fakePad.hold('a'); });
await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
await sleep(300);
assert.equal(await page.run(() => location.pathname + String(document.querySelector('.error') !== null)), '/logintrue');
await press('x');
assert.equal(await value('password'), PASSWORD, 'the press itself has typed one more letter');
await press('b', 'down', 'down', 'a');
await opensHandheld();
await shoot('editor-1920');

// Without the parameter, somebody who logs in with a controller gets the layout for it as well.
await forget();
await page.goto('/');
await arrives('/login');
await press('a');
assert.equal(await isTyping(), false, 'what was held before the page looked does nothing');
await press('a');
await type('ana');
await press('b', 'down', 'a');
await type(PASSWORD);
await press('menu');
await opensHandheld();

// ── a finger alone ──────────────────────────────────────────────────────────

await forget();
await page.send('Emulation.setTouchEmulationEnabled', { enabled: true });
await page.goto('/?ui=handheld');
async function tap(selector: string): Promise<void> {
  const at = await page.run((wanted) => {
    const { x, y, width, height } = document.querySelector(wanted)!.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2, height };
  }, selector);
  assert(at.height >= 44, `${selector} is too small for a finger`);
  await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
  await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(100);
}
const systemKeyboard = async (text: string) => {
  assert.equal(await isTyping(), false);
  assert.equal(await page.run(() => (document.activeElement as HTMLInputElement).inputMode), '', 'the keyboard of the system may come');
  await page.send('Input.insertText', { text });
};
await tap('#login');
await systemKeyboard('ana');
await tap('#password');
await systemKeyboard(PASSWORD);
await tap('.check');
assert.equal(await page.run(() => (document.getElementById('password') as HTMLInputElement).type), 'text');
await fits('touch');
// From the controller to the finger and back, at the same field.
await press('up', 'up', 'a');
assert(await isTyping());
await tap('#osk > div:not([hidden]) [data-do=osk-shift]');
await tap('#osk > div:not([hidden]) > div:nth-child(2) button');
assert.equal(await value('password'), `${PASSWORD}Q`);
await tap('#osk > div:not([hidden]) [data-do=osk-backspace]');
await tap('#password');
await systemKeyboard('');
await tap('form button');
await opensHandheld();
await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });

// ── a keyboard alone ────────────────────────────────────────────────────────

async function key(name: 'Tab' | 'Enter' | ' '): Promise<void> {
  const code = { Tab: 9, Enter: 13, ' ': 32 }[name];
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, windowsVirtualKeyCode: code, text: { Tab: '', Enter: '\r', ' ': ' ' }[name] });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, windowsVirtualKeyCode: code });
}
async function logInWithKeys(): Promise<void> {
  await page.send('Input.insertText', { text: 'ana' });
  await key('Tab');
  await page.send('Input.insertText', { text: PASSWORD });
  assert.equal(await focused(), 'password');
  await key('Enter');
}
await forget();
await page.goto('/');
await page.run(() => { void window.fakePad.hold('rt', 'a'); }); // A switch that is always on, as on some joysticks.
await sleep(300);
await logInWithKeys();
await arrives('/');
await page.shows('New Project');
assert.equal(await page.run(() => document.documentElement.dataset.ccUi ?? ''), '', 'on a computer it is the usual editor');

// ── no JavaScript ───────────────────────────────────────────────────────────

await forget();
await page.send('Emulation.setScriptExecutionDisabled', { value: true });
await page.goto('/?ui=handheld');
await arrives('/login?ui=handheld');
await page.shows('OpenChatCut needs JavaScript.');
await fits('no-script');
await logInWithKeys();
await arrives('/?ui=handheld');
assert(await page.run(() => document.querySelector('meta[name=openchatcut-hosted]') !== null), 'she is in');

await browser.close();
accounts.close();
await stop();
console.log('login-pad.browser.verify: ok');
