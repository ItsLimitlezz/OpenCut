// The real page of a server in a real browser: two people and an older local editor share it, the network
// goes away, somebody else takes the project, and a viewer watches.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openBrowser } from '@remotion/renderer';
import { HOSTED_META } from '../../shared/hosted-editor';
import { isolateVerifyHome } from '../../shared/verify-home';
import type { ProjectDoc } from '../editor/types';
import { transferVerifyDoc } from '../persist/projectTransferVerifyFixtures';
import { TestServer } from './testServer';

const root = await mkdtemp(join(tmpdir(), 'occ-hosted-page-'));
for (const name of Object.keys(process.env)) if (/^(?:OPENCHATCUT_|MEDIA_DIR$|AGENT_IMPORT_ROOTS$)/.test(name)) delete process.env[name];
isolateVerifyHome(root);
process.env.OPENCHATCUT_DATA_DIR = join(root, 'library');
process.env.OPENCHATCUT_SETTINGS_FILE = join(root, 'library', 'settings.env');

const film = (names: string[]): ProjectDoc => ({
  ...transferVerifyDoc,
  assets: [],
  timelines: names.map((name, order) => ({ ...transferVerifyDoc.timelines[0]!, id: `tl_${order}`, name, order, items: [] })),
  activeTimelineId: 'tl_0',
});
const people = { ada: 'Ada', bob: 'Bob' };
const server = new TestServer();
const filmId = server.add('ada', 'Harbour', film(['Main', 'Teaser']));
server.projects.get(filmId)!.roles.set('bob', 'viewer');
server.add('bob', 'Garden', film(['Main']));
const namesOf = (id: string) => server.projects.get(id)!.doc.timelines.map(({ name }) => name);

// ── the server ──────────────────────────────────────────────────────────────

// Building takes most of the time, so a finished build can be given.
const dist = process.env.HOSTED_PAGE_DIST ?? join(root, 'dist');
if (!process.env.HOSTED_PAGE_DIST) {
  const { build } = await import('vite');
  await build({ configFile: 'config/vite.config.ts', logLevel: 'error', build: { outDir: dist, emptyOutDir: true } });
}
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
let isDown = false;

const userOf = (request: IncomingMessage) => /test-user=(\w+)/.exec(request.headers.cookie ?? '')?.[1] as keyof typeof people | undefined;
const http = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', origin);
  const user = userOf(request);
  if (isDown && url.pathname.startsWith('/api/')) {
    request.socket.destroy();
  } else if (url.pathname === '/login-as') { // What the login page does.
    response.writeHead(302, { 'set-cookie': `test-user=${url.searchParams.get('user')}; Path=/`, location: '/' }).end();
  } else if (url.pathname === '/before') { // The origin as an older local editor left it.
    response.writeHead(200, { 'content-type': 'text/html' }).end('<title>before</title>');
  } else if (url.pathname.startsWith('/api/')) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const gone = new AbortController();
    response.on('close', () => gone.abort());
    const answer = await server.respond(user ?? null, new Request(url, {
      method: request.method, headers: request.headers as Record<string, string>, signal: gone.signal,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    })).catch(() => Response.json({ error: 'failed' }, { status: 500 }));
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
  } else if (url.pathname === '/' || url.pathname === '/login') {
    if (!user || url.pathname === '/login') return void response.writeHead(200, { 'content-type': 'text/html' }).end('<title>login</title>');
    const page = JSON.stringify({ user: { id: user, login: user, name: people[user], isAdmin: false } }).replaceAll('"', '&quot;');
    const html = await readFile(join(dist, 'index.html'), 'utf8');
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end(html.replace('<head>', `<head><meta name="${HOSTED_META}" content="${page}">`));
  } else {
    const file = await readFile(join(dist, normalize(url.pathname))).catch(() => null);
    response.writeHead(file ? 200 : 404, { 'content-type': TYPES[extname(url.pathname)] ?? 'application/octet-stream' }).end(file);
  }
});
await new Promise<void>((resolve) => { http.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

// ── the browser ─────────────────────────────────────────────────────────────

const browser = await openBrowser('chrome', {
  browserExecutable: process.env.CC_BROWSER_EXECUTABLE || null,
  chromiumOptions: { gl: 'swangle' },
});

/** Notes every name that the page reads or writes outside the storage of its person. */
function watchStorage(): void {
  const seen: string[] = [];
  Object.assign(window, { sharedNames: seen });
  for (const name of ['getItem', 'setItem', 'removeItem'] as const) {
    const real = Storage.prototype[name];
    Object.assign(Storage.prototype, {
      [name](this: Storage, key: string, ...rest: [string]) {
        if (!key.startsWith('openchatcut-user:')) seen.push(key);
        return Reflect.apply(real, this, [key, ...rest]) as unknown;
      },
    });
  }
  const { open } = IDBFactory.prototype;
  IDBFactory.prototype.open = function openOwn(name, version) {
    if (!name.startsWith('openchatcut-user:')) seen.push(name);
    return open.call(this, name, version);
  };
}

async function newWindow(): Promise<BrowserWindow> {
  const page = await browser.newPage({
    context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined,
  });
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });
  await page.evaluateOnNewDocument(watchStorage);
  return new BrowserWindow(page);
}

type Page = Awaited<ReturnType<typeof browser.newPage>>;

class BrowserWindow {
  private readonly page: Page;
  constructor(page: Page) { this.page = page; }

  goto(path: string) { return this.page.goto({ url: `${origin}${path}`, timeout: 30_000 }); }
  run<Args extends unknown[], Result>(task: (...args: Args) => Result, ...args: Args) {
    return this.page.evaluate(task as never, ...args as unknown as never[]) as Promise<Awaited<Result>>;
  }

  text(): Promise<string> { return this.run(() => document.body.innerText).catch(() => ''); }

  async shows(expected: string | RegExp): Promise<void> {
    await until(async () => {
      const text = await this.text();
      return typeof expected === 'string' ? text.includes(expected) : expected.test(text);
    }, async () => `The page does not show ${String(expected)}, but:\n${(await this.text()).slice(0, 1_500)}`);
  }

  /** Clicks what a person would, by its words. */
  async click(words: string): Promise<void> {
    await until(() => this.run((label) => {
      const found = [...document.querySelectorAll('button, [role=button], div, span')]
        .filter((element) => element.textContent?.trim() === label).at(-1) as HTMLElement | undefined;
      found?.click();
      return found !== undefined;
    }, words), async () => `Nothing says ${words}, but:\n${(await this.text()).slice(0, 1_500)}`);
  }

  close() { return this.page.close(); }
}

async function until(condition: () => Promise<boolean> | boolean, explain: () => Promise<string> | string): Promise<void> {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) if (await condition()) return;
  assert.fail(await explain());
}
const serverHas = (id: string, count: number) => until(() => namesOf(id).length === count, () => `The server has ${namesOf(id).join()}.`);

try {
  // The browser was used by a local editor before.
  let ada = await newWindow();
  await ada.goto('/before');
  await ada.run(async () => {
    localStorage.setItem('cc.locale', 'local');
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('openchatcut', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv').put([{ id: 'old', name: 'Old film', updatedAt: 1 }], 'projects');
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
  });

  // The list, and the project in the editor.
  await ada.goto('/login-as?user=ada');
  await ada.shows('Harbour');
  assert.doesNotMatch(await ada.text(), /Old film|Garden/);
  assert.equal(await ada.run(() => navigator.language), 'en-US');
  await ada.run((id) => { location.hash = `#/editor/${id}`; }, filmId);
  await ada.shows('Teaser');
  await ada.click('＋ Sequence');
  await serverHas(filmId, 3);

  // The next machine, here a new page, opens where she was.
  await until(() => server.projects.get(filmId)!.views.get('ada') !== undefined, () => 'The view did not arrive.');
  const { activeTimelineId } = server.projects.get(filmId)!.doc;
  assert.equal(server.projects.get(filmId)!.views.get('ada')!.timelineId, activeTimelineId);

  // A lost network keeps the changes here, and a window that closes meanwhile leaves them to the next one.
  isDown = true;
  await ada.click('＋ Sequence');
  await ada.shows('Your changes are kept in this browser');
  await ada.close();
  ada = await newWindow();
  await ada.goto(`/#/editor/${filmId}`);
  await ada.shows('The server does not answer');
  isDown = false;
  await serverHas(filmId, 4);
  await until(async () => !(await ada.text()).includes('No connection'), () => 'The notice stays.');

  // Bob logs in in another window of the same browser. Nothing of Ada stays on the screen or is his.
  const bob = await newWindow();
  await bob.goto('/login-as?user=bob');
  await bob.shows('Garden');
  await bob.shows('Harbour'); // Shared with him.
  await ada.shows('Garden');
  assert.deepEqual(await bob.run(() => (window as unknown as { sharedNames: string[] }).sharedNames
    .filter((name) => !['openchatcut-hosted-user', 'openchatcut-return-to'].includes(name))), []);

  // He may only watch the film.
  await bob.run((id) => { location.hash = `#/editor/${id}`; }, filmId);
  await bob.shows('View only.');
  await bob.click('＋ Sequence');
  await sleep(1_500);
  assert.equal(namesOf(filmId).length, 4);
  const project = server.projects.get(filmId)!;
  project.doc = { ...project.doc, timelines: project.doc.timelines.map((timeline, index) => (index ? timeline : { ...timeline, name: 'Recut' })) };
  server.notify();
  await bob.shows('Recut');

  // His own film, changed by somebody else while he was offline with changes: he is asked.
  project.roles.set('bob', 'editor');
  project.writer = undefined; // Ada's window could not give it back under Bob's login. It ends by itself.
  await bob.goto(`/?again#/editor/${filmId}`);
  await bob.shows('Recut');
  isDown = true;
  await bob.click('＋ Sequence');
  await bob.shows('No connection');
  project.doc = { ...project.doc, timelines: project.doc.timelines.slice(0, 2) };
  isDown = false;
  await bob.shows('This project was changed elsewhere');
  assert.equal(namesOf(filmId).length, 2);
  await bob.click('Save mine as a copy');
  await bob.shows('Harbour (my copy)');
  const [copy] = [...server.projects].find(([, { name }]) => name === 'Harbour (my copy)')!;
  assert.equal(namesOf(copy).length, 5);
  assert.equal(namesOf(filmId).length, 2);

  // A login that ended leads through the login page back to the same project.
  await bob.run(() => { document.cookie = 'test-user=; Max-Age=0; Path=/'; });
  server.notify();
  await bob.shows('Your login has ended');
  await bob.click('Log in again');
  await until(() => bob.run(() => document.title === 'login').catch(() => false), () => 'No login page.');
  await bob.goto('/login-as?user=bob');
  await bob.shows('＋ Sequence');
  assert.equal(await bob.run(() => location.hash), `#/editor/${copy}`);

  // The names of all databases say whose they are, except for the one of the local editor, which is as it was.
  const names = await bob.run(async () => (await indexedDB.databases()).map(({ name }) => name!));
  assert(names.length > 0);
  await bob.goto('/before');
  const all = await bob.run(async () => (await indexedDB.databases()).map(({ name }) => name!));
  assert.deepEqual(all.filter((name) => !/^openchatcut-user:(?:ada|bob):/.test(name)), ['openchatcut']);
  assert.deepEqual(server.forbidden, [], 'nothing of this browser is merged into the server');
  await Promise.all([ada.close(), bob.close()]);
} finally {
  await browser.close({ silent: true });
  http.closeAllConnections();
  http.close();
  await rm(root, { recursive: true, force: true });
}
console.log('hostedPage.verify: ok');
