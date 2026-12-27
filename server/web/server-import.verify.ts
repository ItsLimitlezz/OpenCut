// An admin takes media from an approved folder into a project, through the web listener.
// The file of a folder stays where it is. Only the people of the project see it, and only while it is itself.
import { contextFor, createTestProject, principal, refused, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { sha256File } from '../../shared/node-content-hash.ts';
import { SERVER_IMPORT_PATH, SERVER_MEDIA_SCAN_PATH } from '../../shared/hosted-editor.ts';
import { approvals, isReachable } from '../approved-folders.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { stopPreviews } from '../headless/previews.ts';
import { mediaOperations } from '../headless/operations/media.ts';
import { authorizedRoots } from '../local-path-import.ts';
import { resolveUploadFile, uploadDir } from '../media-dir.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { putVideo } from './media-test.ts';
import { mediaRoutes } from './media-routes.ts';
import { createWebServer } from './server.ts';
import { approveForTest } from './test-folders.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

// ── The server ──
console.error = () => undefined;
const api = createHeadlessApi();
await api.start();
const accounts = new TestAccounts();
const admin = accounts.add('admin', true);
const [ana, bob] = [accounts.add('ana'), accounts.add('bob')];
const mine = await createTestProject('Mine');
const theirs = await createTestProject('Theirs');
accounts.roles.set(`id-ana ${mine.id}`, 'editor');
accounts.roles.set(`id-bob ${theirs.id}`, 'editor');
const server = await createWebServer({
  api, accounts, sessionToken, handleLogin: async () => false, handleProjectStore: async () => {}, mediaRoutes, origin: ORIGIN, distDir: DIST,
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = webClient((server.address() as AddressInfo).port);

const { NAS } = approveForTest({ NAS: 'read' }) as { NAS: string };
const film = join(NAS, 'day 1/raw/film.mp4');
mkdirSync(join(NAS, 'day 1/raw'), { recursive: true });
renameSync(putVideo('film.mp4'), film);
const remote = join(TEST_ROOT, 'remote.mp4');
renameSync(putVideo('remote.mp4', { size: '160x90' }), remote);
copyFileSync(film, join(NAS, 'again.mp4'));
writeFileSync(join(NAS, 'day 1/notes.txt'), 'x');
writeFileSync(join(NAS, 'fake.mp4'), 'no video at all');
const secret = join(TEST_ROOT, 'secret.mp4');
copyFileSync(remote, secret);
symlinkSync(secret, join(NAS, 'link.mp4'));

const scan = (paths: string[], token = admin) => call(SERVER_MEDIA_SCAN_PATH, { token, body: { folder: 'NAS', paths } });
/** The last line of the answer, or the answer itself if it was refused before. */
async function importInto(projectId: string, what: object, { token = admin, knownHashes = [] as string[], ...options } = {}) {
  const answer = await call(SERVER_IMPORT_PATH, { token, body: { projectId, knownHashes, ...what }, ...options });
  assert(!answer.text.includes(TEST_ROOT), `an answer says where the folder is: ${answer.text}`);
  const lines = answer.text.trim().split('\n').map((line) => JSON.parse(line));
  return { status: answer.status, ...lines.at(-1) };
}
const importFile = (path: string, options = {}) => importInto(mine.id, { folder: 'NAS', path }, options);
const listing = () => readdirSync(uploadDir(), { recursive: true }).map(String).filter((name) => name !== '.references').sort();
const read = (src: string, token: string) => call(src, { token });

// Only an admin, also for the tools of the built-in agent.
for (const [path, body] of [
  [SERVER_MEDIA_SCAN_PATH, { folder: 'NAS', paths: [''] }],
  [SERVER_IMPORT_PATH, { projectId: mine.id, folder: 'NAS', path: 'fake.mp4', knownHashes: [] }],
  ['/api/local-media/browse', {}], ['/api/local-media/import', { projectId: mine.id, paths: [film], knownHashes: [] }],
  ['/api/local-media/read-text', { path: join(NAS, 'day 1/notes.txt') }],
] as const) {
  assert.equal((await call(path, { token: ana, body })).status, 403, path);
  assert.equal((await call(path, { body })).status, 401, path);
}
assert.deepEqual(listing(), []);

// A folder keeps its shape, and a file that was chosen itself has none.
const found = await scan(['day 1', 'again.mp4']);
assert.deepEqual(found.json.files.map(({ path, name, folders }: Record<string, unknown>) => ({ path, name, folders })), [
  { path: 'day 1/raw/film.mp4', name: 'film.mp4', folders: ['day 1', 'raw'] }, { path: 'again.mp4', name: 'again.mp4', folders: [] },
]);
assert.deepEqual([found.json.files[0].size, found.json.unsupported], [statSync(film).size, 1]);
assert.deepEqual((await scan([''])).json.files.at(-1).folders, ['NAS']);
for (const [path, status] of [['..', 400], ['link.mp4', 404], ['nothing', 404]] as const) assert.equal((await scan([path])).status, status, path);

// The library refers to the file. The project does not change, but its people can read the file, and nobody else.
const before = (await getStoredEntry(`project:${mine.id}`)).value;
const { published } = await importFile('day 1/raw/film.mp4');
const name = published.src.slice('/media/uploads/'.length);
assert.deepEqual([published.name, published.contentHash, published.metadata.kind], ['film.mp4', await sha256File(film), 'video']);
assert.equal(resolveUploadFile(name), film);
assert.deepEqual(listing(), [`.references/${name}.json`], 'nothing was copied');
assert.deepEqual((await getStoredEntry(`project:${mine.id}`)).value, before);
assert.deepEqual([(await read(published.src, admin)).status, (await read(published.src, ana)).status, (await read(published.src, bob)).status], [200, 200, 404]);

// What the project has already is not made ready again.
assert.deepEqual(await importFile('again.mp4', { knownHashes: [published.contentHash] }), { status: 200, duplicate: true });
// What does not work says why, and leaves nothing.
const left = listing();
for (const [path, code, reason] of [
  ['fake.mp4', 'import_failed', 'broken'], ['day 1/notes.txt', 'import_failed', 'unsupported'],
  ['link.mp4', 'not_found', undefined], ['../secret.mp4', 'invalid_request', undefined], ['day 1', 'invalid_request', undefined],
] as const) {
  const outcome = await importFile(path);
  assert.deepEqual([outcome.code, outcome.reason], [code, reason], path);
}
if (process.getuid?.() !== 0) {
  chmodSync(join(NAS, 'fake.mp4'), 0);
  assert.deepEqual((await importFile('fake.mp4')).reason, 'unreadable');
  chmodSync(join(NAS, 'day 1/raw'), 0);
  assert.deepEqual([(await scan(['day 1'])).json.files, (await scan(['day 1'])).json.unreadable], [[], 1]);
  chmodSync(join(NAS, 'day 1/raw'), 0o755);
}
assert.equal((await importInto('00000000-0000-4000-8000-00000000dead', { folder: 'NAS', path: 'again.mp4' })).code, 'not_found');
assert.deepEqual(listing(), left);

// ── Remote keys and the agent ──
const listMedia = mediaOperations.find((operation) => operation.name === 'list_media')!;
const list = (args: object) => listMedia.run(args as never, contextFor(principal(['import'], mine.id))) as Promise<{ entries: { path: string }[] }>;
assert.deepEqual((await list({})).entries.map(({ path }) => path), authorizedRoots());
assert.deepEqual((await list({ path: join(NAS, 'day 1') })).entries.map(({ path }) => path), [join(NAS, 'day 1/raw')]);
const browse = (body: object) => call('/api/local-media/browse', { token: admin, body });
assert((await browse({})).json.entries.some(({ path }: { path: string }) => path === NAS));
assert.equal((await browse({ path: TEST_ROOT })).status, 400);
assert.equal((await call('/api/local-media/read-text', { token: admin, body: { path: join(NAS, 'day 1/notes.txt') } })).status, 200);
// Not a folder with the library, where a key for one project would find the media of all.
process.env.OPENCHATCUT_FOLDERS_DIR = TEST_ROOT;
process.env.OPENCHATCUT_FOLDERS = JSON.stringify([{ name: 'library', writable: false, unmounted: '' }]);
assert(!authorizedRoots().includes(join(TEST_ROOT, 'library')));
const stored = join(uploadDir(), 'theirs.mp4');
copyFileSync(secret, stored);
assert.equal((await importInto(mine.id, { folder: 'library', path: relative(join(TEST_ROOT, 'library'), stored) })).code, 'forbidden');
assert.equal((await call(SERVER_MEDIA_SCAN_PATH, { token: admin, body: { folder: 'library', paths: [''] } })).status, 403);

// ── Later ──
// Somebody who may write there puts a link in the place of the film. What it leads to stays closed.
approveForTest({ NAS: 'read' });
const kept = join(TEST_ROOT, 'kept.mp4');
renameSync(film, kept);
symlinkSync(secret, film);
assert.equal((await read(published.src, ana)).status, 404);
rmSync(film);
renameSync(kept, film);
assert.equal((await read(published.src, ana)).status, 200);
// The NAS is off, and comes back.
renameSync(NAS, `${NAS}.off`);
assert.deepEqual([(await read(published.src, ana)).status, (await read(published.src, bob)).status], [503, 404]);
assert.equal(resolveUploadFile(name), null);
assert.deepEqual([(await importFile('again.mp4')).code, (await importFile('again.mp4')).reason, (await scan([''])).json.reason], ['unavailable', 'away', 'away']);
await refused(list({ path: NAS }), 'unavailable');
renameSync(`${NAS}.off`, NAS);
assert.equal((await read(published.src, ana)).status, 200);
// Known to be off, it is not even asked: a real one would stop everything there.
renameSync(NAS, `${NAS}.off`);
await isReachable(approvals()[0]!);
renameSync(`${NAS}.off`, NAS);
assert.equal(resolveUploadFile(name), null);
await isReachable(approvals()[0]!);
assert.equal(resolveUploadFile(name), film);

await stopPreviews();
await api.close();
server.close();
server.closeAllConnections();
console.log('server-import.verify: ok');
process.exit();
