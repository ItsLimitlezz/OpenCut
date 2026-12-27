// The stores of the editor on a server: documents go only through its operations, what fails is an error
// instead of an empty list, and nothing is kept in or taken from this browser.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { SetStateAction } from 'react';
import { transferVerifyDoc, transferVerifyMediaRows } from '../persist/projectTransferVerifyFixtures';

const page = { user: { id: 'ada', login: 'ada', name: 'Ada', isAdmin: true } };
let isDown = false;
let loggedIn = 'ada';
/** Whose requests end without an answer after the server did what they ask. */
let losesAnswerOf = '';
Object.assign(globalThis, {
  document: { querySelector: () => ({ getAttribute: () => JSON.stringify(page) }), documentElement: {} },
  sessionStorage: { getItem: () => null, setItem: () => undefined },
  fetch: async (url: string, init?: RequestInit) => {
    if (isDown) throw new TypeError('no connection');
    const response = await server.respond(loggedIn, new Request(new URL(url, 'http://editor.test'), init));
    if (losesAnswerOf && url.includes(losesAnswerOf)) {
      losesAnswerOf = '';
      throw new TypeError('connection reset');
    }
    return response;
  },
});
// Not before now: the stores decide when they load whether they belong to a server.
const { ServerError, TestServer } = await import('./testServer');
const server = new TestServer();
const store = await import('../persist/projectStore');
const versions = await import('../persist/versionStore');
const { scanUnreferenced, purgeProjectCascade } = await import('../persist/mediaCleanup');
const { importProjectPackage } = await import('../persist/projectTransfer');
const { kvGet, kvSet, kvKeys } = await import('../persist/sharedKv');
const { setActiveSession } = await import('./activeSession');
const { browserDrafts } = await import('./drafts');
const { callOperation, OperationError } = await import('./headlessClient');
const { readHostedDocument } = await import('./hostedProjects');
const { ProjectSession } = await import('./projectSession');
const { hydrateProjectPosters } = await import('../components/dashboard/useDashboardModel');
const { messageOf } = await import('./retry');

const isOperationError = (code: string) => (error: unknown) => error instanceof OperationError && error.code === code;
const titled = (name: string) => ({ ...transferVerifyDoc, timelines: transferVerifyDoc.timelines.map((timeline) => ({ ...timeline, name })) });

// Projects.
const created = await store.createProject('Film', transferVerifyDoc, { description: 'For the launch' });
await server.run('bob', 'import_project_document', { name: 'Not for Ada', doc: transferVerifyDoc });
assert.deepEqual((await store.listProjects()).map(({ name }) => name), ['Film']);
assert.equal((await store.loadProject(created.id))?.timelines[0]!.name, 'Sequence 1');
await store.renameProject(created.id, 'Feature');
assert.equal((await store.duplicateProject(created.id))?.name, '[Copy] Feature');
isDown = true;
await assert.rejects(store.listProjects(), isOperationError('offline'), 'a server that is away is no empty library');
await assert.rejects(store.duplicateProject(created.id), isOperationError('offline'));
isDown = false;
// Somebody else logged in with the cookie of this browser, but this page still shows Ada's projects.
loggedIn = 'bob';
await assert.rejects(store.listProjects(), isOperationError('unauthenticated'));
await assert.rejects(store.renameProject(created.id, 'Stolen'), isOperationError('unauthenticated'));
loggedIn = 'ada';

// What went wrong is said in the words of the page, not of the server or of fetch.
assert.match(messageOf(new OperationError('offline', 'Failed to fetch')), /服务器没有响应/);
assert.match(messageOf(new OperationError('forbidden', 'update_project needs a key with the "edit" scope.')), /权限/);
assert.equal(messageOf(new OperationError('forbidden', 'a.mp4 is not yours.', { media: ['a.mp4'] })), 'a.mp4 is not yours.');

// Only the open project can be saved, and only through its session.
assert.equal((await store.saveProject(created.id, titled('nowhere'))).status, 'failed');
const session = new ProjectSession({
  projectId: created.id, clientId: 'here', call: callOperation, drafts: { ...browserDrafts, find: async () => null, put: async () => undefined, remove: async () => undefined },
  readDocument: readHostedDocument,
});
await session.open();
setActiveSession(session);
const saved = await store.saveProject(created.id, titled('by an agent'));
assert.deepEqual([saved.status, saved.saved], ['saved', true]);
assert.equal(server.projects.get(created.id)!.doc.timelines[0]!.name, 'by an agent');

// A version is of what the person sees, although the server makes it from what it has.
session.update(titled('on the screen'));
const version = await versions.saveVersion(created.id, 'Rough cut', titled('on the screen'));
assert.equal(server.projects.get(created.id)!.versions[0]!.doc.timelines[0]!.name, 'on the screen');
assert.equal(await versions.saveAutomaticVersion(created.id, 'auto', transferVerifyDoc), null);
const [entry, ...others] = await versions.listVersionEntries(created.id);
assert.deepEqual([entry!.name, entry!.doc, others.length], ['Rough cut', undefined, 0]);
assert.equal((await versions.loadVersionDoc(created.id, entry!)).timelines[0]!.name, 'on the screen');
await versions.deleteVersion(created.id, version.id);
assert.equal((await versions.listVersionEntries(created.id)).length, 0);
session.close();
setActiveSession(null);

// What belongs to the person beside the documents is on the server, not here, and never merged into it.
await kvSet(`creative-mode:${created.id}`, 'trailer');
assert.equal(server.entries.get(`ada creative-mode:${created.id}`), 'trailer');
server.entries.set(`ada creative-mode:${created.id}`, 'from another machine');
assert.equal(await kvGet(`creative-mode:${created.id}`), 'from another machine');
isDown = true;
await assert.rejects(kvSet('creative-mode:x', 'lost'), 'a write that only this browser would have is no success');
await assert.rejects(kvGet(`creative-mode:${created.id}`));
isDown = false;
assert.deepEqual(await kvKeys(), [], 'the keys of projects are not listed');

// The product library: what somebody saved is there the next time, for them only, and can be changed.
const products = await import('../products/store');
const { draftProduct } = await import('../products/catalog');
const salt = await products.save({ ...draftProduct(), name: 'Sea salt' });
server.entries.set('bob product-library:v1:secret', { ...salt, id: 'secret', name: 'Not for Ada' });
assert.deepEqual((await products.list()).map(({ name }) => name), ['Sea salt']);
await products.save({ ...salt, name: 'Smoked salt' });
assert.deepEqual((await products.list()).map(({ name }) => name), ['Smoked salt']);

// A list that other windows add to goes with what this window knew of it, so that the server can tell what is new.
const { respond } = server;
const sent: { value: unknown; base?: unknown }[] = [];
server.respond = async (user, request) => {
  if (request.method === 'PUT') sent.push(await request.clone().json());
  return respond.call(server, user, request);
};
server.entries.set(`ada review:${created.id}`, ['a']);
await kvGet(`review:${created.id}`);
await kvSet(`review:${created.id}`, ['a', 'b']);
await kvSet(`review:${created.id}`, ['b']);
await kvSet(`creative-mode:${created.id}`, 'trailer');
assert.deepEqual(sent.map(({ value, base }) => [value, base]), [[['a', 'b'], ['a']], [['b'], ['a', 'b']], ['trailer', undefined]]);

// The pictures of the project list: also for somebody who may not store them, and no longer fetched once the list is left.
const { run } = server;
server.run = async (user, name, args, signal) => (
  name === 'render_frames' ? { images: [{ data: 'cGljdHVyZQ==' }] } : run.call(server, user, name, args, signal)
);
server.respond = async (user, request) => (
  request.method === 'PUT' ? Response.json({ error: 'You may only look at this project.' }, { status: 403 }) : respond.call(server, user, request)
);
server.projects.get(created.id)!.doc.timelines[0]!.items.push({ ...transferVerifyDoc.timelines[0]!.items[0]!, id: 'picture', kind: 'image' });
let thumbs: Record<string, string> = {};
const showThumbs = (next: SetStateAction<Record<string, string>>) => { thumbs = typeof next === 'function' ? next(thumbs) : next; };
const listed = [{ id: created.id, name: 'Feature', updatedAt: 1 }];
await hydrateProjectPosters(listed, new Set(), showThumbs, new AbortController().signal);
assert.deepEqual(thumbs, { [created.id]: 'data:image/jpeg;base64,cGljdHVyZQ==' });
const list = new AbortController();
const calls: (AbortSignal | undefined)[] = [];
server.run = async (_user, _name, _args, signal) => {
  calls.push(signal);
  list.abort();
  signal?.throwIfAborted();
  throw new Error('This download goes on.');
};
await hydrateProjectPosters(listed, new Set(), showThumbs, list.signal).catch(() => undefined);
assert.deepEqual(calls.map((signal) => signal?.aborted), [true]);
Object.assign(server, { run, respond });

// A package: its media first, then the document that names them where they are now.
const media = 'sound'.repeat(10);
const packageOf = (src: string) => new Blob([
  `${JSON.stringify({ format: 'openchatcut-project@2', type: 'manifest', name: 'From home', exportedAt: '', doc: transferVerifyDoc, creativeMode: 'trailer' })}\n`,
  ...transferVerifyMediaRows(src, media),
]);
losesAnswerOf = '/uploads/';
const imported = await importProjectPackage(packageOf('/media/uploads/source.bin'));
const [uploadId, upload] = [...server.uploads][0]!;
assert.equal(createHash('sha256').update(upload.bytes).digest('hex'), createHash('sha256').update(media).digest('hex'));
const { doc: arrived } = server.projects.get(imported.meta.id)!;
assert.equal(arrived.assets[0]!.src, `/media/uploads/${uploadId}.bin`);
assert.equal(server.projects.get(imported.meta.id)!.writer, undefined, 'the import gives the project back');
assert.deepEqual([imported.mediaRestored, imported.mediaMissing], [1, []]);
assert.equal(await store.loadCreativeMode(imported.meta.id), 'trailer');
// One that fails leaves nothing behind.
const count = server.projects.size;
server.run = (user, name, args, signal) => (
  name === 'publish_upload' ? Promise.reject(new ServerError('storage_full')) : run.call(server, user, name, args, signal)
);
await assert.rejects(importProjectPackage(packageOf('/media/uploads/source.bin')));
server.run = run;
assert.equal(server.projects.size, count);

// Deleting goes to the trash of the server, and its media are not this page's business.
await assert.rejects(scanUnreferenced(), /not here/, 'only the server can say what nobody uses');
assert.deepEqual(await purgeProjectCascade(created.id), { filesDeleted: 0 });
assert(!server.projects.has(created.id));

assert.deepEqual(server.forbidden, [], 'no document, list or merge goes past the operations');
console.log('hostedStores.verify: ok');
