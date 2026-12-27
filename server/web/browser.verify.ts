// The web editor as people use it: a real `occ serve`, the built page and two browsers. Ana uploads, edits,
// changes machines, loses the network, exports and leaves. An admin works with the agent, which a provider on
// this machine answers. Neither the service nor the browsers reach any other machine.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { openTestBrowser, until, type BrowserWindow } from '../../src/hosted/testBrowser.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { USER_HEADER } from '../../shared/hosted-editor.ts';
import { API_PREFIX } from '../headless/contract.ts';
import { probeMediaFile } from '../plugins/probe-media.ts';
import { openAccounts } from './accounts.ts';
import { putVideo } from './media-test.ts';
import { LAST_WORDS, SPOKEN, startProvider } from './test-provider.ts';
import { startWebService } from './test-service.ts';

const PASSWORD = 'a long enough password';
const DOWNLOADS = join(TEST_ROOT, 'downloads');
mkdirSync(DOWNLOADS);

const provider = await startProvider();
const { origin: ORIGIN, launcher, stop } = await startWebService(provider);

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
// Her page tells the server where she is every few seconds, and another one asks for that only when it opens.
await until(async () => (await call(ana, 'open_project', { projectId })).view?.frame === 27, () => 'The server does not know where Ana is.');

// Another machine opens the project as she left it. It only watches until she takes over there.
const { revision } = await stored();
const laptop = await second.newWindow();
await logIn(laptop, 'ana');
await laptop.run((id) => { location.hash = `#/editor/${id}`; }, projectId);
await laptop.shows('You are editing this project in another window.');
await until(async () => await timecode(laptop) === await timecode(ana), async () => `The laptop is at ${await timecode(laptop)} and Ana at ${await timecode(ana)}.`);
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

await Promise.all([first.close(), second.close()]);
accounts.close();
provider.close();
await stop();
console.log('browser.verify: ok');
