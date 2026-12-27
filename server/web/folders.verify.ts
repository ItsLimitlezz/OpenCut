// The approved folders of the machine, through the web listener: only an admin sees them, nothing leads out of
// them, and no answer says where they are.
import { refused, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, linkSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { APPROVED_FOLDERS_PATH, type ApprovedFolderEntry } from '../../shared/hosted-editor.ts';
import { isDiskMissing } from '../approved-folders.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { approvedFolders, resolveApproved } from './folders.ts';
import { createWebServer } from './server.ts';
import { approveForTest, FOLDERS_DIR } from './test-folders.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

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
const ask = async (query: Record<string, string> = {}, token: string | undefined = admin) => {
  const answer = await call(`${APPROVED_FOLDERS_PATH}?${new URLSearchParams(query)}`, { token });
  assert(!answer.text.includes(TEST_ROOT), `an answer says where the folder is: ${answer.text}`);
  return answer;
};
const names = ({ json }: Awaited<ReturnType<typeof ask>>) => json.entries.map(({ name }: ApprovedFolderEntry) => name);

// Nothing is approved, so nothing is there.
assert.deepEqual((await ask()).json, { folders: [] });
assert.equal((await ask({ folder: 'Videos' })).status, 404);

const { Videos, 'Фильмы 2': films } = approveForTest({ Videos: 'read', 'Фильмы 2': 'write', gone: 'read' }) as Record<string, string> & { Videos: string };
rmSync(join(FOLDERS_DIR, 'gone'), { recursive: true });
const secret = join(FOLDERS_DIR, 'not-approved');
mkdirSync(join(Videos, 'day 1/raw'), { recursive: true });
mkdirSync(join(Videos, '.hidden'));
mkdirSync(secret);
for (const file of ['clip 10.mp4', 'clip 2.MOV', 'voice.wav', 'logo.svg', 'notes.txt', '.env', 'day 1/a&b=c #1%.mp4']) writeFileSync(join(Videos, file), 'four');
writeFileSync(join(secret, 'private.mp4'), 'x');
// A name that is no text, which only Linux allows.
if (process.platform === 'linux') linkSync(join(Videos, 'voice.wav'), Buffer.concat([Buffer.from(join(Videos, 'bad')), Buffer.from([0xff]), Buffer.from('.wav')]));
symlinkSync('../day 1/raw', join(Videos, '.hidden/inside'));
symlinkSync(join(secret, 'private.mp4'), join(Videos, 'link.mp4'));
symlinkSync('../not-approved', join(Videos, 'link'));
symlinkSync('../nowhere', join(Videos, 'dangling'));
symlinkSync('day 1/raw', join(Videos, 'raw'));

assert.deepEqual((await ask()).json, { folders: [
  { name: 'Videos', writable: false, reachable: true }, { name: 'Фильмы 2', writable: true, reachable: true }, { name: 'gone', writable: false, reachable: false },
] });
const top = await ask({ folder: 'Videos' });
assert.deepEqual(top.json, { folder: 'Videos', path: '', truncated: false, cannotWrite: 'read-only', entries: [
  { name: 'day 1', kind: 'directory' }, { name: 'raw', kind: 'directory' }, { name: '.hidden', kind: 'directory' },
  { name: 'clip 2.MOV', kind: 'video', size: 4 }, { name: 'clip 10.mp4', kind: 'video', size: 4 },
  { name: 'logo.svg', kind: 'svg', size: 4 }, { name: 'voice.wav', kind: 'audio', size: 4 },
] });
assert.deepEqual(names(await ask({ folder: 'Videos', path: '/day 1//./' })), ['raw', 'a&b=c #1%.mp4']);
assert.equal((await ask({ folder: 'Videos', path: '/day 1//./' })).json.path, 'day 1');
assert.deepEqual(names(await ask({ folder: 'Videos', path: '.hidden' })), ['inside'], 'a link that stays inside');

// Out of the folder there is no way, and no answer tells whether something is there.
for (const [path, status] of [
  ['..', 400], ['../not-approved', 400], ['day 1/../..', 400], ['a\0', 400],
  ['link', 404], ['link/private.mp4', 404], ['link/missing.mp4', 404], ['link.mp4', 404], ['dangling', 404], ['missing', 404], ['voice.wav', 404], ['voice.wav/x', 404],
] as const) assert.equal((await ask({ folder: 'Videos', path })).status, status, path);
for (const folder of ['', '.', '..', 'not-approved', 'Videos/day 1', '../folders/Videos']) assert.equal((await ask({ folder })).status, 404, folder);
assert.deepEqual([(await ask({ folder: 'gone' })).status, (await ask({ folder: 'gone' })).json.code], [503, 'unavailable']);

// Everybody else is refused, and nothing can be sent there.
for (const query of [{}, { folder: 'Videos' }] as Record<string, string>[]) assert.equal((await ask(query, member)).status, 403);
assert.equal((await call(APPROVED_FOLDERS_PATH)).status, 401);
assert.equal((await call(APPROVED_FOLDERS_PATH, { token: member, body: { folder: 'Фильмы 2', path: '', name: 'mine' } })).status, 403);

// What the storage and the import use.
assert.equal(await resolveApproved('Videos', 'raw'), join(Videos, 'day 1/raw'));
assert.equal(await resolveApproved('Videos', ''), Videos);
await refused(resolveApproved('Videos', 'new.mp4'), 'not_found');
await refused(resolveApproved('Videos', 'link.mp4'), 'not_found');
await refused(resolveApproved('Videos', 'voice.wav', { write: true }), 'forbidden', /--writable/);
await refused(resolveApproved('gone', ''), 'unavailable');
assert.equal(await resolveApproved('Фильмы 2', 'new', { write: true }), join(films!, 'new'));
symlinkSync('../not-approved', join(films!, 'link'));
symlinkSync('../not-approved/made-through-a-link', join(films!, 'dangling'));
for (const path of ['link/new.mp4', 'dangling', 'two/new']) await refused(resolveApproved('Фильмы 2', path, { write: true }), 'not_found');
await refused(resolveApproved('Фильмы 2', '../x', { write: true }), 'invalid_request');

// ── A new folder ──
{
  const make = async (folder: string, path: string, name: unknown) => {
    const answer = await call(APPROVED_FOLDERS_PATH, { token: admin, body: { folder, path, name } });
    assert(!answer.text.includes(TEST_ROOT), answer.text);
    return [answer.status, answer.status === 200 ? answer.json : answer.json.code];
  };
  assert.deepEqual(await make('Фильмы 2', '', 'Проекты'), [200, { folder: 'Фильмы 2', path: 'Проекты' }]);
  assert.deepEqual(await make('Фильмы 2', '/Проекты/', '2026 #1'), [200, { folder: 'Фильмы 2', path: 'Проекты/2026 #1' }]);
  assert.deepEqual(names(await ask({ folder: 'Фильмы 2', path: 'Проекты' })), ['2026 #1']);
  assert.deepEqual(await make('Фильмы 2', '', 'Проекты'), [409, 'conflict']);
  for (const name of ['', ' ', '.', '..', 'a/b', '../x', 'a\\b', 'a\nb', 'x'.repeat(256), 7]) assert.deepEqual(await make('Фильмы 2', '', name), [400, 'invalid_request'], String(name));
  for (const path of ['link', 'missing', 'dangling']) assert.deepEqual(await make('Фильмы 2', path, 'x'), [404, 'not_found'], path);
  assert.deepEqual(await make('Фильмы 2', '..', 'x'), [400, 'invalid_request']);
  assert.deepEqual(await make('Videos', '', 'x'), [403, 'forbidden']);
}

// ── What belongs to somebody else ──
if (process.getuid?.() !== 0) {
  mkdirSync(join(films!, 'theirs'), { mode: 0o555 });
  assert.equal((await ask({ folder: 'Фильмы 2', path: 'theirs' })).json.cannotWrite, 'owner');
  assert.equal((await ask({ folder: 'Фильмы 2' })).json.cannotWrite, undefined);
  for (const path of ['theirs', 'theirs/new']) await refused(resolveApproved('Фильмы 2', path, { write: true }), 'unavailable', /number 1000/);
  assert.equal((await call(APPROVED_FOLDERS_PATH, { token: admin, body: { folder: 'Фильмы 2', path: 'theirs', name: 'x' } })).status, 503);
}

// Round in a circle, and out of the folder and back in again.
symlinkSync('circle', join(films!, 'circle'));
symlinkSync('../Фильмы 2/many', join(films!, 'outside'));
for (const path of ['circle', 'outside']) assert.equal((await ask({ folder: 'Фильмы 2', path })).status, 404, path);

// More than one answer has.
mkdirSync(join(films!, 'many'));
for (let index = 0; index < 2100; index += 1) writeFileSync(join(films!, 'many', `${index}.jpg`), '');
const many = await ask({ folder: 'Фильмы 2', path: 'many' });
assert.deepEqual([many.json.entries.length, many.json.truncated, names(many).slice(0, 3)], [2000, true, ['0.jpg', '1.jpg', '2.jpg']]);

if (process.getuid?.() !== 0) {
  chmodSync(join(Videos, 'day 1'), 0);
  assert.equal((await ask({ folder: 'Videos', path: 'day 1' })).status, 503);
  chmodSync(join(Videos, 'day 1'), 0o755);
}

// ── A NAS that is not mounted ──
// The container got the empty folder of the first disk. Once the NAS comes, it is on top of that, and may go again.
const before = '640 630 8:2 /mnt/my\\040nas /folders/nas ro,relatime master:1 - ext4 /dev/sda2 rw\n641 630 8:2 /srv /folders/other ro - ext4 /dev/sda2 rw\n';
const after = `${before}700 640 0:60 / /folders/nas rw,noatime master:300 - nfs4 nas:/share rw\n`;
assert.equal(isDiskMissing(before, '/folders/nas', '/mnt/my nas'), true);
assert.equal(isDiskMissing(after, '/folders/nas', '/mnt/my nas'), false);
assert.equal(isDiskMissing(before, '/folders/other', ''), false);
assert.equal(isDiskMissing('', '/folders/nas', '/mnt/my nas'), false);
assert.deepEqual((await approvedFolders()).map(({ reachable }) => reachable), [true, true, false]);

// A NAS further inside: in /mnt, say, where most people have theirs. server/approved-disks.verify.ts mounts real ones.
approveForTest({ 'Фильмы 2': 'write' }, { 'Фильмы 2': ['nas', 'gone'] });
for (const name of ['nas', 'nas/left behind']) mkdirSync(join(films!, name));
symlinkSync('nas', join(films!, 'to the nas'));
if (process.platform === 'linux') {
  const listed = (await ask({ folder: 'Фильмы 2' })).json.entries as ApprovedFolderEntry[];
  assert.deepEqual(listed.filter(({ reachable }) => reachable === false), [{ name: 'nas', kind: 'directory', reachable: false }]);
  assert(!listed.some(({ name }) => name === 'to the nas'));
  for (const path of ['nas', 'nas/left behind', 'to the nas']) {
    assert.equal((await ask({ folder: 'Фильмы 2', path })).status, 503, path);
    for (const file of [path, `${path}/new`]) await refused(resolveApproved('Фильмы 2', file, { write: true }), 'unavailable');
    assert.equal((await call(APPROVED_FOLDERS_PATH, { token: admin, body: { folder: 'Фильмы 2', path, name: 'x' } })).status, 503);
  }
  assert.deepEqual(readdirSync(join(films!, 'nas')), ['left behind']);
  // Not there at all, such as the place of a memory stick that somebody took out.
  assert.equal((await ask({ folder: 'Фильмы 2', path: 'gone' })).status, 503);
}

server.close();
server.closeAllConnections();
console.log('folders.verify: ok');
process.exit();
