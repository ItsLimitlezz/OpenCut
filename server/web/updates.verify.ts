// The button "Update server", through the web listener: only an admin on a page of this server may press it,
// and nothing that the folder in the container says is believed as it is.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { SERVER_UPDATE_PATH, type ServerUpdate } from '../../shared/hosted-editor.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

process.env.TMPDIR = join(TEST_ROOT, 'tmp');
const folder = join(process.env.TMPDIR, 'occ-update');
mkdirSync(process.env.TMPDIR, { recursive: true });
await initializeSqliteProjectStore();

const accounts = new TestAccounts();
const admin = accounts.add('admin', true);
const member = accounts.add('member');
accounts.roles.set('id-member p1', 'owner');
const server = await createWebServer({
  api: createHeadlessApi(), accounts, sessionToken, handleLogin: async () => false, handleProjectStore: async () => {},
  mediaRoutes: [], origin: ORIGIN, distDir: DIST,
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = webClient((server.address() as AddressInfo).port);
const read = async () => (await call(SERVER_UPDATE_PATH, { token: admin })).json as ServerUpdate;
const press = (action: unknown, options = {}) => call(SERVER_UPDATE_PATH, { token: admin, body: { action }, ...options });
const request = () => (existsSync(join(folder, 'request')) ? readFileSync(join(folder, 'request'), 'utf8') : null);
const back = (name: string, seconds: number) => { const at = Date.now() / 1000 - seconds; utimesSync(join(folder, name), at, at); };

const NOTHING: ServerUpdate = {
  helper: false, phase: 'idle', installed: null, latest: null, count: 0, titles: [], building: false, error: null, detail: [], jobs: 0,
};
const [OLD, NEW] = ['a', 'b'].map((letter) => ({ commit: letter.repeat(40), date: '2026-12-26T21:36:42+00:00' })) as [ServerUpdate['installed'], ServerUpdate['latest']];
const lineOf = (name: string, version: typeof OLD) => `${name} ${version!.commit} ${version!.date}\n`;
const write = (text: string) => { writeFileSync(join(folder, 'state'), text); };

// Without the helper the button says what to do, and leaves nothing behind.
assert.deepEqual(await read(), NOTHING);
const refused = await press('update');
assert.deepEqual([refused.status, refused.json.code], [503, 'unavailable']);
assert.match(refused.json.error, /update-helper\.sh install/);

mkdirSync(folder);
write(`phase idle\n${lineOf('installed', OLD)}${lineOf('latest', NEW)}count 2\ntitle One\ntitle <b>Two</b>\n`);
writeFileSync(join(folder, 'alive'), '');
back('state', 3600);
const known = { ...NOTHING, helper: true, installed: OLD, latest: NEW, count: 2, titles: ['One', '<b>Two</b>'] };
assert.deepEqual(await read(), known);

// Everybody else is refused.
for (const [options, status] of [
  [{ token: undefined }, 401], [{ token: member }, 403],
  [{ headers: { origin: 'https://other.example' } }, 403], [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403],
  [{ headers: { 'content-type': 'text/plain' } }, 415],
] as const) assert.equal((await press('update', options)).status, status, JSON.stringify(options));
assert.equal((await call(SERVER_UPDATE_PATH, { token: member })).status, 403);
for (const action of ['', 'install', 'update\n', ['update'], null, undefined]) assert.equal((await press(action)).status, 400, String(action));
for (const path of ['/x', '/']) assert.equal((await call(SERVER_UPDATE_PATH + path, { token: admin })).status, 403);
assert.equal(request(), null);

// It is under way from the moment that somebody asked, and until the helper is idle again.
for (const [action, phase] of [['check', 'checking'], ['update', 'updating']] as const) {
  const answer = await press(action);
  assert.deepEqual([answer.status, answer.json.phase, request()], [200, phase, action]);
  rmSync(join(folder, 'request'));
  assert.equal((await read()).phase, phase, 'the helper has the word, but has not written yet');
  write(`phase ${phase}\n${lineOf('installed', OLD)}`);
  back('alive', 600);
  assert.deepEqual(await read(), { ...NOTHING, helper: true, phase, installed: OLD }, 'busy, and so not alive');
  write(`phase idle\n${lineOf('installed', NEW)}error failed\ndetail one\n`);
  assert.deepEqual(await read(), { ...NOTHING, helper: true, installed: NEW, error: 'failed', detail: ['one'] });
  writeFileSync(join(folder, 'alive'), '');
}

// A helper that has gone is not waited for.
back('alive', 600);
back('state', 600);
assert.deepEqual(await read(), NOTHING);

// Nonsense in the folder is no error, and does not get through.
writeFileSync(join(folder, 'alive'), '');
write(`phase dancing\ninstalled ${'z'.repeat(40)} now\nlatest ${'a'.repeat(40)} yesterday-ish\ncount -1\nerror <script>\n${`title ${'x'.repeat(5000)}\n`.repeat(100)}\nnoise`);
const odd = await read();
assert.deepEqual({ ...odd, titles: [] }, { ...NOTHING, helper: true });
assert.deepEqual([odd.titles.length, odd.titles[0]!.length], [20, 300]);

server.close();
server.closeAllConnections();
console.log('updates.verify: ok');
process.exit();
