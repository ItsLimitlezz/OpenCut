// The web editor as people use it: a real `occ serve`, the built page and two browsers. Ana uploads, edits,
// changes machines, loses the network, exports and leaves. An admin works with the agent, which a provider on
// this machine answers. Neither the service nor the browsers reach any other machine.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { offlineBrowser, openTestBrowser, pageBuild, until, type BrowserWindow } from '../../src/hosted/testBrowser.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { USER_HEADER } from '../../shared/hosted-editor.ts';
import { API_PREFIX } from '../headless/contract.ts';
import { probeMediaFile } from '../plugins/probe-media.ts';
import { openAccounts } from './accounts.ts';
import { putVideo } from './media-test.ts';
import { LAST_WORDS, SPOKEN, startProvider } from './test-provider.ts';

const PASSWORD = 'a long enough password';
const RENDERER = process.env.CC_REMOTION_BUNDLE ?? join(TEST_ROOT, 'renderer');
const DOWNLOADS = join(TEST_ROOT, 'downloads');
const BLOCKED = join(TEST_ROOT, 'blocked');
mkdirSync(DOWNLOADS);

// ── the service ─────────────────────────────────────────────────────────────

const children = new Set<ChildProcessByStdio<null, Readable, Readable>>();
let log = '';
process.prependListener('exit', (code) => {
  if (code) console.error(`The service said:\n${log.slice(-6_000)}`);
  children.forEach((child) => child.kill('SIGKILL'));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

function startNode(args: readonly string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.stderr.on('data', (chunk) => { log += chunk; });
  return child;
}

/** In its own process, because webpack would block this one. A finished one can be given, like the page. */
async function buildRenderer(): Promise<void> {
  if (process.env.CC_REMOTION_BUNDLE) return;
  const [module, folder] = [import.meta.resolve('../../remotion/serve-bundle.mjs'), RENDERER].map((value) => JSON.stringify(value));
  const [status] = await once(startNode(['--import', 'tsx', '-e', `import(${module}).then((bundle) => bundle.prebuildServeBundle(${folder}))`]), 'exit');
  assert.equal(status, 0);
}

// For the service and everything that it starts. The check of the machine wants models that a checkout lacks.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
writeFileSync(PRELOAD, `
  import { appendFileSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  import { Socket } from 'node:net';
  registerHooks({ load: (url, context, next) => (url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context)) });
  const { connect } = Socket.prototype;
  Socket.prototype.connect = function (...args) {
    const [target, second] = Array.isArray(args[0]) ? args[0] : args;
    const host = typeof target === 'object' ? target.host : typeof second === 'string' ? second : undefined;
    if (host === undefined || /^(?:127\\.|localhost$|::1$)/.test(host)) return connect.apply(this, args);
    appendFileSync(${JSON.stringify(BLOCKED)}, host + '\\n');
    return this.destroy(Object.assign(new Error('This verify has no internet.'), { code: 'ENETUNREACH' }));
  };
`);
const NO_PROGRAM = join(TEST_ROOT, 'no-program.sh'); // Instead of the agents that a developer has installed.
writeFileSync(NO_PROGRAM, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

const provider = await startProvider();
const settingsFile = process.env.OPENCHATCUT_SETTINGS_FILE!;
mkdirSync(dirname(settingsFile), { recursive: true });
writeFileSync(settingsFile, provider.settings);
const [dist, launcher, port] = await Promise.all([pageBuild(TEST_ROOT), offlineBrowser(TEST_ROOT), freePort(), buildRenderer()]);
const ORIGIN = `http://127.0.0.1:${port}`;
const service = startNode([
  '--import', 'tsx', join(import.meta.dirname, '../../cli/main.ts'), 'serve', '--port', '0', '--json',
  '--web-dir', dist, '--web-origin', ORIGIN, '--web-port', String(port),
], {
  NODE_OPTIONS: `--import ${PRELOAD}`, CC_REMOTION_BUNDLE: RENDERER, CC_BROWSER_EXECUTABLE: launcher, TMPDIR: TEST_ROOT,
  OPENCHATCUT_CLAUDE_CODE_PATH: NO_PROGRAM, OPENCHATCUT_CODEX_PATH: NO_PROGRAM, OPENCHATCUT_COPILOT_PATH: NO_PROGRAM,
});
await Promise.race([once(service.stdout, 'data'), once(service, 'exit').then(() => assert.fail('the service did not start'))]);

// ── people ──────────────────────────────────────────────────────────────────

// As `occ user` in a terminal, which is another process with the same database.
const accounts = openAccounts();
const invitation = accounts.addUser({ login: 'admin', isAdmin: true }); // The first one has to be an admin.
const [first, second] = await Promise.all([openTestBrowser(launcher, ORIGIN), openTestBrowser(launcher, ORIGIN)]);

async function acceptInvitation(page: BrowserWindow, login: string, { code }: { code: string }): Promise<void> {
  await page.goto(`/invite#${login}.${code}`);
  await page.write('#password', PASSWORD);
  await page.run(() => document.querySelector('form')!.requestSubmit());
  await page.shows('New Project');
}
async function logIn(page: BrowserWindow, login: string): Promise<void> {
  await page.goto('/');
  await page.write('#login', login);
  await page.write('#password', PASSWORD);
  await page.run(() => document.querySelector('form')!.requestSubmit());
  await page.shows('New Project');
}
async function logOut(page: BrowserWindow, [account, way] = ['Account', 'Log out']): Promise<void> {
  await page.click(account!);
  await page.click(way!);
  await until(() => page.run(() => location.pathname === '/login').catch(() => false), () => 'No login page.');
}
/** In the timeline. */
const press = (page: BrowserWindow, key: string) => page.run((name) => {
  for (const type of ['keydown', 'keyup']) {
    document.querySelector('.cc-timeline')!.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true }));
  }
}, key);
/** Goes to a frame of the first seconds. A busy page draws late and may count a key twice, so it looks where it is. */
async function seek(page: BrowserWindow, frame: number): Promise<void> {
  const current = async () => Math.round(Number((await timecode(page)).split(':')[1]) * 30);
  await until(async () => {
    const before = await current();
    if (before === frame) return true;
    await press(page, before > frame ? 'ArrowLeft' : 'ArrowRight');
    for (let wait = 0; wait < 10 && await current() === before; wait += 1) await sleep(50);
    return false;
  }, async () => `The playhead stays at frame ${await current()}.`);
}
/** Cuts the first part of the video, which stays selected. */
async function cut(page: BrowserWindow, frame: number): Promise<void> {
  await seek(page, frame);
  await press(page, 'c');
}
/** An operation as the page calls it. */
const call = (page: BrowserWindow, name: string, args: object): Promise<any> => page.run(async (path, header, body) => {
  const { user } = JSON.parse(document.querySelector('meta[name=openchatcut-hosted]')!.getAttribute('content')!) as { user: { id: string } };
  const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', [header]: user.id }, body });
  return (await response.json() as { result: unknown }).result;
}, `${API_PREFIX}/${name}`, USER_HEADER, JSON.stringify(args));
const timecode = (page: BrowserWindow) => page.run(() => document.querySelector('.cc-timeline-timecode')?.textContent?.split(' / ')[0] ?? '').catch(() => '');
const setOffline = (page: BrowserWindow, offline: boolean) => (
  page.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }));

let projectId = '';
const stored = async () => (await loadOfflineStoredProject(projectId))!;
const saved = (condition: (doc: ProjectDoc) => boolean, what: string) => (
  until(async () => condition((await stored()).doc), async () => `${what} is not saved in ${JSON.stringify((await stored()).doc).slice(0, 3_000)}`));
const clips = (doc: ProjectDoc) => doc.timelines[0]!.items.filter(({ kind }) => kind === 'video').length;

// ── Ana ─────────────────────────────────────────────────────────────────────

const ana = await first.newWindow();
await acceptInvitation(ana, 'ana', accounts.addUser({ login: 'ana', isAdmin: false }));
await logOut(ana);
await logIn(ana, 'ana');

// A new project with a video that she uploads, and a cut in it.
await ana.click('New Project');
await ana.shows('Drop media here');
projectId = (await listExternalProjects())[0]!.id;
const video = putVideo('harbour.mp4', { seconds: 2 });
const { root } = await ana.send<{ root: { nodeId: number } }>('DOM.getDocument');
const { nodeId } = await ana.send<{ nodeId: number }>('DOM.querySelector', {
  nodeId: root.nodeId, selector: '.cc-preview-stage input[type=file]',
});
await ana.send('DOM.setFileInputFiles', { nodeId, files: [video] });
await saved((doc) => clips(doc) === 1 && doc.assets.length === 1
  && doc.timelines[0]!.items.every(({ src }) => src === undefined || src.startsWith('/media/uploads/')), 'The video');
await cut(ana, 27);
await saved((doc) => clips(doc) === 2, 'The cut');
const place = await timecode(ana);

// Another machine opens the project as she left it. It only watches until she takes over there.
const { revision } = await stored();
const laptop = await second.newWindow();
await logIn(laptop, 'ana');
await laptop.run((id) => { location.hash = `#/editor/${id}`; }, projectId);
await laptop.shows('You are editing this project in another window.');
await until(async () => await timecode(laptop) === place, async () => `The laptop is at ${await timecode(laptop)}.`);
assert.equal((await stored()).revision, revision, 'to look changes nothing');
await cut(ana, 22);
await saved((doc) => clips(doc) === 3, 'The next cut');
await setOffline(ana, true);
await cut(ana, 17); // Only this browser knows of it when the laptop takes over.
await laptop.click('Take over');
await cut(laptop, 12);
await saved((doc) => clips(doc) === 4, 'What was cut on the laptop');
await setOffline(ana, false);
await ana.shows('Some of your changes are not on the server yet.');
await ana.click('Save mine as a copy');
const findCopy = async () => (await listExternalProjects()).find(({ name }) => name.endsWith('(my copy)'));
await until(async () => (await ana.run(() => location.hash)) === `#/editor/${(await findCopy())?.id}`, () => 'The copy does not open.');
const copy = (await findCopy())!;
assert.equal(clips((await loadOfflineStoredProject(copy.id))!.doc), 4);
await ana.run((id) => { location.hash = `#/editor/${id}`; }, projectId);
await ana.shows('You are editing this project in another window.');

// The network goes while she edits. What she did is saved when it returns.
await setOffline(laptop, true);
await cut(laptop, 7);
await laptop.shows('Your changes are kept in this browser');
assert.equal(clips((await stored()).doc), 4);
await setOffline(laptop, false);
await saved((doc) => clips(doc) === 5, 'What was cut without a network');
await until(async () => !(await laptop.text()).includes('No connection'), () => 'The notice stays.');

// An export goes on after her window has closed. The file is there for her in any other.
await laptop.click('Export MP4');
await laptop.click('Export video');
await until(async () => (await call(ana, 'list_jobs', { projectId })).jobs.length === 1, () => 'The export did not start.');
await laptop.close();
await until(async () => {
  const { jobs: [job] } = await call(ana, 'list_jobs', { projectId });
  assert(['queued', 'running', 'completed'].includes(job.status), JSON.stringify(job));
  return job.status === 'completed';
}, () => 'The export takes too long.', 300);
await ana.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DOWNLOADS });
await ana.click('Export History');
await until(() => ana.offers('Delete'), async () => `No finished export in:\n${await ana.text()}`);
await ana.run(() => (document.querySelector('a[download]') as HTMLAnchorElement).click());
const downloaded = () => readdirSync(DOWNLOADS).find((name) => name.endsWith('.mp4'));
await until(() => downloaded() !== undefined, () => `Downloaded: ${readdirSync(DOWNLOADS).join()}`);
const file = join(DOWNLOADS, downloaded()!);
assert.equal(((await probeMediaFile(file)) as { format: { duration: string } }).format.duration.slice(0, 1), '2');

// What she deletes is in the trash, and comes back from there.
const projectCount = async () => (await listExternalProjects()).length;
await ana.goto('/');
await ana.click('Delete');
await ana.click('Confirm Delete');
await until(async () => await projectCount() === 1, () => 'Nothing was deleted.');
await ana.click('Trash');
await ana.click('Restore');
await ana.shows('The trash is empty');
assert.equal(await projectCount(), 2);

// Her language and colours stay hers. Vera, who uses the same browser after her, may look but not touch.
await ana.goto('/?again');
await ana.click('Switch UI language');
await ana.click('Tema');
await ana.run(() => { [...document.querySelectorAll<HTMLElement>('[role=menuitemradio][aria-checked=false]')].at(-1)!.click(); });
const skin = () => document.documentElement.dataset.ccSkin;
const chosen = await ana.run(skin);
await ana.goto('/');
await ana.shows('Nuovo progetto');
assert.equal(await ana.run(skin), chosen);
await logOut(ana, ['Account', 'Esci']);
const vera = ana;
accounts.addUser({ login: 'ben', isAdmin: false });
await acceptInvitation(vera, 'vera', accounts.addUser({ login: 'vera', isAdmin: false }));
assert.notEqual(await vera.run(skin), chosen);
assert.doesNotMatch(await vera.text(), /my copy/);
accounts.grant('vera', projectId, 'viewer');
await vera.run((id) => { location.hash = `#/editor/${id}`; }, projectId);
await vera.shows('View only.');
await until(() => vera.offers('Export History'), () => 'She does not see the exports.');
assert.deepEqual(await Promise.all(['Upload media', 'Export MP4'].map((name) => vera.offers(name))), [false, false]);
accounts.revoke('vera', projectId);
await vera.shows('You no longer have access to this project.');
await vera.close();

// An admin lets the agent work. It edits, makes a picture and listens, and the project keeps all of it.
const admin = await second.newWindow();
await admin.goto('/');
await logOut(admin); // Ana, on the laptop.
await acceptInvitation(admin, 'admin', invitation);
await admin.run((id) => { location.hash = `#/editor/${id}`; }, projectId);
await admin.write('[data-cc-chat-composer]', 'Make a sequence and a picture, and write down what is said.');
await admin.click('Send (Enter)');
await admin.shows(LAST_WORDS);
assert.deepEqual(provider.asked.filter((line) => line.startsWith('{"error"')), []);
await saved(({ timelines, assets }) => timelines.some(({ name }) => name === 'Agent cut')
  && assets.some(({ kind, src }) => kind === 'image' && src.startsWith('/media/uploads/'))
  && timelines[0]!.items.some(({ transcript }) => transcript?.map(({ text }) => text).join(' ') === SPOKEN.join(' ')), 'What the agent did');
await admin.close();
assert.equal(existsSync(BLOCKED) ? readFileSync(BLOCKED, 'utf8') : '', '', 'the service wanted to reach another machine');

await Promise.all([first.close(), second.close()]);
accounts.close();
provider.close();
service.kill('SIGTERM');
assert.deepEqual(await once(service, 'exit'), [0, null]);
console.log('browser.verify: ok');
