// Who gets what in the web editor with everything real: the listener, the accounts, the media library, the
// project store and the way projects are saved. Ana and Ben own a project each, Vera may look at Ana's, an
// admin sees all. Whatever the table of routes offers is asked for Ana's project by people without it.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, request, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { USER_HEADER } from '../../shared/hosted-editor.ts';
import { artifactStore, storeArtifact } from '../headless/artifacts.ts';
import { API_PREFIX } from '../headless/contract.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { OPERATIONS } from '../headless/registry.ts';
import { uploadDir } from '../media-dir.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { openAccounts } from './accounts.ts';
import { mediaRoutes } from './media-routes.ts';
import { putVideo } from './media-test.ts';
import { openWebParts } from './parts.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, webClient, type Answer, type Call } from './test-web.ts';

await initializeSqliteProjectStore();
const parts = await openWebParts(ORIGIN);
const api = createHeadlessApi();
await api.start();
const server = await createWebServer({ ...parts, origin: ORIGIN, distDir: DIST, api });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const web = webClient(port);

// As `occ user` in a terminal, which is another process with the same database.
const terminal = openAccounts();

/** Somebody who was invited, chose a password and has the editor open. */
async function invited(login: string, isAdmin = false) {
  const { code, user } = terminal.addUser({ login, isAdmin });
  const { headers } = await web('/invite', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: String(new URLSearchParams({ code, password: `password of ${login}` })),
  });
  const cookie = headers['set-cookie']![0]!.split(';')[0]!;
  const own = { cookie, [USER_HEADER]: user.id };
  const ask = (path: string, options: Call = {}): Promise<Answer> => web(path, { ...options, headers: { ...own, ...options.headers } });
  return {
    login, headers: own, ask,
    call: (name: string, args: object) => ask(`${API_PREFIX}/${name}`, { body: args }),
    async do(name: string, args: object): Promise<any> {
      const { status, json } = await ask(`${API_PREFIX}/${name}`, { body: args });
      assert.equal(status, 200, `${login}: ${name}: ${JSON.stringify(json)}`);
      return json.result;
    },
    store: (path: string, options?: Call) => ask(`/api/project-store${path}`, options),
  };
}
type Person = Awaited<ReturnType<typeof invited>>;
const [admin, ana, ben, vera] = await Promise.all([invited('admin', true), invited('ana'), invited('ben'), invited('vera')]);

/** Sends a file the way the editor does. Returns its address in the media library. */
async function upload(person: Person, projectId: string, path: string, fileName: string): Promise<string> {
  const bytes = readFileSync(path);
  const { upload: { id: uploadId } } = await person.do('create_upload', { projectId, fileName, sizeBytes: bytes.length });
  const sent = await person.ask(`${API_PREFIX}/uploads/${projectId}/${uploadId}?offset=0`, {
    method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' },
  });
  assert.equal(sent.status, 200, sent.text);
  await person.do('complete_upload', { projectId, uploadId, sha256: createHash('sha256').update(bytes).digest('hex') });
  return (await person.do('publish_upload', { projectId, uploadId })).src;
}

/** Changes a project as its only writer, like a window that opens, edits and closes. */
async function save(person: Person, projectId: string, change: (doc: any) => void): Promise<Answer> {
  const clientId = randomUUID();
  const { doc, revision } = await person.do('open_project', { projectId });
  const { epoch } = await person.do('claim_writer', { projectId, clientId, expectedRevision: revision });
  change(doc);
  const answer = await person.call('save_project', { projectId, clientId, epoch, expectedRevision: revision, doc });
  await person.do('release_writer', { projectId, clientId, epoch });
  return answer;
}
const clip = (src: string) => ({ id: randomUUID(), track: 'track_v1', kind: 'video', name: 'Clip', src, startFrame: 0, durationInFrames: 30 });

// ── what they have ──────────────────────────────────────────────────────────

const film = (await ana.do('create_project', { name: 'Harbour' })).projectId as string;
const garden = (await ben.do('create_project', { name: 'Garden' })).projectId as string;
terminal.grant('vera', film, 'viewer');

const video = putVideo('source.mp4');
const src = await upload(ana, film, video, 'harbour.mp4');
const file = src.slice('/media/uploads/'.length);
const saved = await save(ana, film, (doc) => {
  doc.timelines[0].items.push(clip(src), {
    id: 'title', track: 'track_v1', kind: 'text', name: 'Title', startFrame: 30, durationInFrames: 30, props: { text: 'lighthouse' },
  });
});
assert.equal(saved.status, 200, saved.text);
const { version } = await ana.do('save_version', { projectId: film, name: 'First cut' });
const { revision } = await ana.do('open_project', { projectId: film });
const { proposal } = await ana.do('propose_edit', {
  projectId: film, expectedRevision: revision, summary: 'Shorter', edits: [{ tool: 'move_item', args: { itemId: 'title', startFrame: 60 } }],
});
const { upload: unfinished } = await ana.do('create_upload', { projectId: film, fileName: 'later.mp4', sizeBytes: 5 });
const { job } = await ana.do('start_export', { projectId: film, name: 'Harbour' });
await ana.do('cancel_job', { projectId: film, jobId: job.id });
writeFileSync(join(TEST_ROOT, 'export.mp4'), 'a finished film');
writeFileSync(join(TEST_ROOT, 'check.json'), JSON.stringify({ status: 'issues', attempts: 1 }));
const artifact = await storeArtifact({
  projectId: film, jobId: job.id, revision, name: 'Harbour', sourcePath: join(TEST_ROOT, 'export.mp4'), media: { mime: 'video/mp4', ext: 'mp4' },
  check: { status: 'issues', sourcePath: join(TEST_ROOT, 'check.json') },
});
for (const key of ['chat', 'review', 'thumb', 'jobs']) {
  const { status, text } = await ana.store('/entry', { method: 'PUT', body: { key: `${key}:${film}`, value: key === 'thumb' ? 'lighthouse' : [{ id: 'lighthouse' }] } });
  assert.equal(status, 200, text);
}
const vector = Array.from({ length: 512 }, (_, index) => (index ? 0 : 1));
await ana.store('/semantic-vectors/upsert', { body: { scopeId: film, assetId: 'lighthouse', samples: [{ assetId: 'lighthouse', sampleTime: 1, vector }] } });

// ── nobody without the project gets any of it ───────────────────────────────

const ids = { versionId: version.id, proposalId: proposal.id, uploadId: unfinished.id, jobId: job.id, artifactId: artifact.id };
const own = OPERATIONS.filter(({ inputSchema }) => 'projectId' in (inputSchema.properties as object));
const argumentsOf = ({ inputSchema }: (typeof own)[number]) => ({
  projectId: film, ...Object.fromEntries(Object.entries(ids).filter(([name]) => name in (inputSchema.properties as object))),
});
const mediaRequests: ReadonlyArray<readonly [method: string, (address: string) => string, body?: (address: string) => object]> = [
  ['GET', (address) => address],
  ...['media-poster', 'media-frame', 'filmstrip', 'waveform', 'preview-proxy', 'preview-proxy-file']
    .map((route) => ['GET', (address: string) => `/api/${route}?src=${encodeURIComponent(address)}`] as const),
  ...['normalize-media', 'extract-audio'].map((route) => ['POST', () => `/api/${route}`, (address: string) => ({ src: address })] as const),
  ['POST', () => '/api/probe-media', (address) => ({ source: address })],
];
for (const { methods, path } of mediaRoutes) {
  assert(mediaRequests.some(([method, address]) => methods.includes(method) && path.test(address(src).split('?')[0]!)), `${path} is not asked here`);
}
const askMedia = (person: Person, [method, path, body]: (typeof mediaRequests)[number], address: string) => (
  person.ask(path(address), { method, body: body?.(address) }));

async function getsNothing(person: Person): Promise<void> {
  assert(!JSON.stringify(await person.do('list_projects', {})).includes(film), 'the list');
  assert(!(await person.store('/entry?key=projects')).text.includes(film), 'the list in the store');
  const answers = await Promise.all([
    ...own.map(async (operation) => [operation.name, await person.call(operation.name, argumentsOf(operation))] as const),
    ...['project', 'versions', 'chat', 'proposal', 'review', 'thumb', 'jobs', 'agent-runtime', 'offline-edit-session', 'project-edit-ownership']
      .map(async (key) => [key, await person.store(`/entry?key=${key}:${film}`)] as const),
    ...['chat', 'review', 'thumb'].map(async (key) => [`put ${key}`, await person.store('/entry', { method: 'PUT', body: { key: `${key}:${film}`, value: [] } })] as const),
    ['search', await person.store(`/search?q=lighthouse&project=${film}`)] as const,
    ['hybrid', await person.store('/hybrid-search', { body: { query: 'lighthouse', projectId: film } })] as const,
    ['vectors', await person.store('/semantic-vectors/search', { body: { scopeId: film, queryVector: vector, limit: 1 } })] as const,
    ['purge', await person.store('/project/purge', { body: { projectId: film } })] as const,
    ['artifact', await person.ask(`${API_PREFIX}/artifacts/${film}/${artifact.id}`)] as const,
    ['part of an artifact', await person.ask(`${API_PREFIX}/artifacts/${film}/${artifact.id}`, { headers: { range: 'bytes=0-3' } })] as const,
    ['chunk', await person.ask(`${API_PREFIX}/uploads/${film}/${unfinished.id}?offset=0`, {
      method: 'PUT', body: 'bytes', headers: { 'content-type': 'application/octet-stream' },
    })] as const,
  ]);
  for (const [name, { status, text }] of answers) assert.equal(status, 403, `${person.login}: ${name}: ${text}`);
  // Without a project a search has no answer either.
  for (const { status, text } of [await person.store('/search?q=lighthouse'), await person.store('/hybrid-search', { body: { query: 'lighthouse' } })]) {
    assert.equal(status, 400, text);
  }
  // Her file, in the project of somebody else as well, and a file that does not exist look the same.
  for (const request of mediaRequests) {
    const [hers, none] = [await askMedia(person, request, src), await askMedia(person, request, '/media/uploads/no-such-file.mp4')];
    assert.deepEqual([hers.status, hers.text], [404, none.text], `${person.login}: ${request[1](src)}`);
  }
  for (const headers of [{ range: 'bytes=0-99' }, { range: 'bytes=-1' }, { 'if-none-match': '*' }]) {
    assert.equal((await person.ask(src, { headers })).status, 404, JSON.stringify(headers));
  }
  for (const address of [`/media/uploads/%${file.charCodeAt(0).toString(16)}${file.slice(1)}`, `/media/uploads/./${file}`, `/media//uploads/${file}`]) {
    const { status } = await person.ask(address);
    assert([403, 404].includes(status), `${address}: ${status}`);
  }
}
await getsNothing(ben);

/** Names a file that is not theirs in every place where a person can write something. */
async function cannotAdopt(person: Person, projectId: string): Promise<void> {
  const other = await person.do('open_project', { projectId });
  const spellings = [src, `${src}?v=1`, `/media/uploads/%${file.charCodeAt(0).toString(16)}${file.slice(1)}`, `${ORIGIN}${src}`];
  for (const address of spellings) {
    const refused = await save(person, projectId, (doc) => { doc.timelines[0].items.push(clip(address)); });
    assert.deepEqual([refused.status, refused.json.error.code], [403, 'forbidden'], address);
  }
  const inAsset = structuredClone(other.doc);
  inAsset.assets.push({ id: 'a', kind: 'video', name: 'Hers', src, durationInFrames: 30 });
  const inCode = structuredClone(other.doc);
  inCode.timelines[0].items.push({
    id: 'g', track: 'track_v1', kind: 'motion-graphic', name: 'Graphic', startFrame: 0, durationInFrames: 30, code: `() => <Img src="${src}" />`, props: {},
  });
  for (const doc of [inAsset, inCode]) {
    const refused = await person.call('import_project_document', { name: 'Mine', doc });
    assert.deepEqual([refused.status, refused.json.error?.code], [403, 'forbidden'], `${doc === inCode ? 'code' : 'asset'}: ${refused.text}`);
  }
  const edits = [{ tool: 'add_item', args: { kind: 'video', src, track: 'V1', startFrame: 0, durationInFrames: 30 } }];
  for (const name of ['apply_edit', 'propose_edit']) {
    const { status } = await person.call(name, { projectId, expectedRevision: other.revision, summary: 'Hers', edits });
    assert(status >= 400, `${name} took a file that is not in the project`);
  }
  assert.equal((await person.call('prepare_previews', { projectId, names: [file], profile: '720p' })).status, 404);
  // What a project keeps beside its document does not give the file either.
  await person.store('/entry', { method: 'PUT', body: { key: `review:${projectId}`, value: [{ id: 'x', src }] } });
  await person.store('/entry', { method: 'PUT', body: { key: `chat:${projectId}`, value: { messages: [{ src }], llm: [] } } });
  assert.equal((await person.do('open_project', { projectId })).revision, other.revision);
  assert.equal((await person.ask(src)).status, 404);
}
await cannotAdopt(ben, garden);
await getsNothing(ben);

// The same for somebody without an account, and for a cookie that somebody made up.
for (const headers of [{}, { cookie: '__Host-occ_session=made-up' }]) {
  for (const path of [src, `${API_PREFIX}/artifacts/${film}/${artifact.id}`, `/api/project-store/entry?key=project:${film}`]) {
    assert.equal((await web(path, { headers })).status, 401, path);
  }
  assert.equal((await web(`${API_PREFIX}/open_project`, { headers, body: { projectId: film } })).status, 401);
}

// ── a viewer sees all of it and changes nothing ─────────────────────────────

const everything = async () => JSON.stringify([
  await Promise.all(['project', 'versions', 'review', 'thumb', 'jobs'].map((key) => getStoredEntry(`${key}:${film}`))),
  (await getStoredEntry('projects')).value, await artifactStore.list(film), (await ana.do('list_uploads', { projectId: film })).uploads,
  (await ana.do('list_proposals', { projectId: film })).proposals,
]);
const before = await everything();
assert.deepEqual((await vera.do('list_projects', {})).projects.map(({ id }: { id: string }) => id), [film]);
assert.equal((await vera.do('open_project', { projectId: film })).role, 'viewer');
const part = await vera.ask(src, { headers: { range: 'bytes=4-7' } });
assert.deepEqual([part.status, part.text, part.headers['cache-control']], [206, 'ftyp', 'private, no-cache']);
assert.equal((await vera.ask(`/api/media-poster?src=${encodeURIComponent(src)}`)).status, 200);
assert.equal((await vera.ask(`${API_PREFIX}/artifacts/${film}/${artifact.id}`)).text, 'a finished film');
assert.deepEqual((await vera.do('get_export_check', { projectId: film, artifactId: artifact.id })).check, { status: 'issues', attempts: 1 });
for (const format of ['motion_graphics', 'fcpxml', 'jianying']) {
  assert.equal((await vera.call('start_export', { projectId: film, format })).status, 403, format);
}
assert.equal((await vera.store(`/search?q=lighthouse&project=${film}`)).status, 200);
assert.equal((await vera.do('read_version_document', { projectId: film, versionId: version.id })).doc.timelines.length, 1);
for (const operation of own.filter(({ mutates, scope }) => mutates && scope !== 'read')) {
  const { status, text } = await vera.call(operation.name, argumentsOf(operation));
  assert.equal(status, 403, `${operation.name}: ${text}`);
}
for (const key of ['review', 'thumb', 'jobs', 'chat']) {
  assert.equal((await vera.store('/entry', { method: 'PUT', body: { key: `${key}:${film}`, value: [] } })).status, 403, key);
  assert.equal((await vera.store(`/entry?key=${key}:${film}`, { method: 'DELETE' })).status, 403, key);
}
assert.equal((await vera.store('/semantic-vectors/clear', { body: { scopeId: film } })).status, 403);
assert.equal((await vera.store('/project/purge', { body: { projectId: film } })).status, 403);
assert.equal((await vera.ask(`${API_PREFIX}/uploads/${film}/${unfinished.id}?offset=0`, {
  method: 'PUT', body: 'bytes', headers: { 'content-type': 'application/octet-stream' },
})).status, 403);
for (const request of mediaRequests.filter(([, , body]) => body)) {
  if (request[1](src) !== '/api/probe-media') assert.equal((await askMedia(vera, request, src)).status, 404, request[1](src));
}
assert.equal(await everything(), before);
const sketch = (await vera.do('create_project', { name: 'Sketch' })).projectId as string;
assert.equal((await vera.do('open_project', { projectId: sketch })).role, 'owner', 'she may have projects of her own');

// ── an admin has them all ───────────────────────────────────────────────────

const all = (await admin.do('list_projects', {})).projects.map(({ id }: { id: string }) => id);
for (const id of [film, garden, sketch]) assert(all.includes(id));
assert.equal((await admin.do('open_project', { projectId: garden })).role, 'owner');
assert.equal((await admin.ask(src, { headers: { range: 'bytes=0-0' } })).status, 206);
for (const route of ['/api/keys', '/api/skills']) {
  assert.equal((await admin.ask(route)).status, 200, route);
  for (const person of [ana, ben, vera]) assert.equal((await person.ask(route)).status, 403, `${person.login}: ${route}`);
}

// ── what is taken away ends at once ─────────────────────────────────────────

// Large enough that a player which reads slowly still waits for the rest.
truncateSync(join(uploadDir(), file), 64 * 1024 * 1024);
/** Begins a request, reads nothing of the answer, and says whether the server still has the connection open. */
async function open({ headers }: Person, path: string, body?: object): Promise<() => boolean> {
  const arrived = once(server, 'request') as Promise<[IncomingMessage, ServerResponse]>;
  const req = request({
    host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', agent: false,
    headers: { host: new URL(ORIGIN).host, origin: ORIGIN, 'content-type': 'application/json', ...headers },
  }).on('error', () => undefined).on('response', (res) => res.pause().on('error', () => undefined));
  req.end(body && JSON.stringify(body));
  const [, res] = await arrived;
  return () => !res.closed;
}
const { revision: current } = await ana.do('open_project', { projectId: film });
const watch = [`${API_PREFIX}/watch_project`, { projectId: film, afterRevision: current, waitMs: 25_000 }] as const;
terminal.grant('ben', film, 'editor');
assert.equal((await ben.do('open_project', { projectId: film })).role, 'editor');
const connections: Array<readonly [string, () => boolean]> = [];
for (const person of [vera, ben, ana]) {
  connections.push([`${person.login} watches`, await open(person, ...watch)], [`${person.login} plays`, await open(person, src)]);
}
const openOnes = () => connections.filter(([, isOpen]) => isOpen()).map(([name]) => name);
await sleep(2_200);
assert.equal(openOnes().length, 6, openOnes().join());
const revokedAt = Date.now();
terminal.revoke('ben', film);
terminal.revokeSessions('vera');
await sleep(3_000 - (Date.now() - revokedAt));
assert.deepEqual(openOnes(), ['ana watches', 'ana plays']);
assert.equal((await vera.call('list_projects', {})).status, 401);
await getsNothing(ben);
assert.equal((await ana.do('open_project', { projectId: film })).role, 'owner', 'she lost nothing');

server.close();
server.closeAllConnections();
terminal.close();
await api.close();
console.log('isolation.verify: passed');
process.exit();
