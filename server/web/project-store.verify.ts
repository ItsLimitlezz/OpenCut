// What people who log in get from /api/project-store, and what two of them do to each other there.
import { createTestProject } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_STATUS, type JsonObject } from '../headless/contract.ts';
import { toApiError } from '../headless/dispatch.ts';
import { getStoredEntry, setStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import type { Accounts, ProjectRole, WebUser } from './contract.ts';
import { handleWebProjectStore } from './project-store.ts';

const user = (id: string, isAdmin = false): WebUser => ({ id, login: id, name: id, isAdmin });
const root = user('root', true);
const boss = user('boss', true);
const [olga, eddie, vera, stranger] = ['olga', 'eddie', 'vera', 'stranger'].map((id) => user(id)) as [WebUser, WebUser, WebUser, WebUser];
const roles = new Map<string, ProjectRole>();
const accounts: Accounts = {
  sessionFor: () => null,
  roleIn: ({ id, isAdmin }, projectId) => (isAdmin ? 'owner' : roles.get(`${id} ${projectId}`) ?? null),
  projectsOf: ({ id }) => new Set([...roles.keys()].filter((key) => key.startsWith(`${id} `)).map((key) => key.split(' ')[1]!)),
  peopleOf: (projectId) => [...roles.keys()].filter((key) => key.endsWith(` ${projectId}`)).map((key) => key.split(' ')[0]!),
  grantCreated() {},
  checkPassword: async () => null,
  userOfKey: () => null,
  personOf: () => null,
  forgetProject: (projectId) => { for (const key of roles.keys()) if (key.endsWith(` ${projectId}`)) roles.delete(key); },
  close() {},
};

// As the gate calls it: with the body read, and errors in the form that the editor expects here.
const server = createServer((req, res) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { user: caller, body } = JSON.parse(String(req.headers['x-call'])) as { user: WebUser; body?: JsonObject };
    const url = new URL(req.url!, 'http://edit.example');
    await handleWebProjectStore({ req, url, session: { id: 's', user: caller }, accounts, body }, res);
  })().catch((error: unknown) => {
    const { code, message, details } = toApiError(error, 'test');
    res.writeHead(ERROR_STATUS[code], { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...details, error: message, code }));
  });
});
await once(server.listen(0, '127.0.0.1'), 'listening');
const { port } = server.address() as AddressInfo;

async function call(caller: WebUser, method: string, path: string, body?: JsonObject): Promise<{ status: number; json: any }> {
  const response = await fetch(`http://127.0.0.1:${port}/api/project-store${path}`, { method, headers: { 'x-call': JSON.stringify({ user: caller, body }) } });
  return { status: response.status, json: await response.json() };
}
const get = async (caller: WebUser, key: string) => (await call(caller, 'GET', `/entry?key=${encodeURIComponent(key)}`)).json;
const put = (caller: WebUser, key: string, value: unknown, base?: unknown) => (
  call(caller, 'PUT', '/entry', { key, value, ...(base === undefined ? {} : { base }) }));
const remove = (caller: WebUser, key: string) => call(caller, 'DELETE', `/entry?key=${encodeURIComponent(key)}`);
const post = (caller: WebUser, path: string, body: JsonObject) => call(caller, 'POST', path, body);
const ok = async (work: Promise<{ status: number; json: any }>) => {
  const { status, json } = await work;
  assert.equal(status, 200, JSON.stringify(json));
  return json;
};
const refused = async (work: Promise<{ status: number; json: any }>, status = 403) => {
  const answer = await work;
  assert.equal(answer.status, status, JSON.stringify(answer.json));
  assert.equal(typeof answer.json.error, 'string');
  return answer.json;
};

const { id } = await createTestProject('Shared');
const { id: secret } = await createTestProject('Secret');
roles.set(`olga ${id}`, 'owner').set(`eddie ${id}`, 'editor').set(`vera ${id}`, 'viewer');
await setStoredEntry(`chat:${id}`, { messages: ['of the operator'], llm: [] });
await setStoredEntry(`agent-runtime:${id}`, {
  version: 1, revision: 1, projectId: id, durability: 'local-sidecar', updatedAt: 1, runs: [], approvals: [], checkpoints: [], artifacts: [],
});

// Nobody writes a document or the list of projects here, or reads the whole library.
for (const caller of [root, olga]) {
  await refused(call(caller, 'GET', ''));
  await refused(post(caller, '/merge', { entries: { projects: [] } }));
  await refused(post(caller, '/project-document/write', { operation: 'project-document-write', key: `project:${id}`, expectedRevision: null, value: {} }));
  await refused(post(caller, '/export-recovery/lease', { operation: 'export-recovery-lease' }));
  for (const key of ['projects', `project:${id}`, `versions:${id}`, `external-proposal:${id}`, `project-edit-ownership:${id}`,
    `offline-edit-session:${id}`, `headless-approval:${id}:x`, `web-own:${id}:${eddie.id}:chat`]) {
    await refused(put(caller, key, []));
    await refused(remove(caller, key));
  }
  await refused(put(caller, `agent-session-generation:${id}`, {}), 400);
}
assert.equal((await getStoredEntry(`project:${id}`)).found, true);

// Members see their projects only, and nothing of others.
assert.deepEqual((await get(eddie, 'projects')).value.map((project: { id: string }) => project.id), [id]);
assert.equal((await get(root, 'projects')).value.length, 2);
assert.equal((await get(eddie, `project:${id}`)).found, true);
for (const key of [`project:${secret}`, `chat:${secret}`, `jobs:${secret}`, `versions:${secret}`, `web-own:${id}:olga:chat`]) {
  assert.equal((await call(eddie, 'GET', `/entry?key=${key}`)).status, 403, key);
}
assert.equal((await call(stranger, 'GET', `/entry?key=project:${id}`)).status, 403);
await refused(put(vera, `thumb:${id}`, 'x'));
await ok(put(eddie, `thumb:${id}`, 'x'));
assert.deepEqual(await get(vera, `thumb:${id}`), { found: true, value: 'x' });
await refused(put(root, 'thumb:no-such-project', 'x'), 404);

// What belongs to no project belongs to the person.
await ok(put(eddie, 'settings', { theme: 'dark' }));
await ok(put(olga, 'settings', { theme: 'light' }));
assert.deepEqual((await get(eddie, 'settings')).value, { theme: 'dark' });
assert.equal((await get(root, 'settings')).found, false);
assert.equal((await get(olga, `web-user:${eddie.id}:settings`)).found, false);
// The names of them can be listed, which the product library needs. Nobody sees those of others or of projects.
await ok(put(olga, 'product-library:v1:salt', { name: 'Sea salt' }));
assert.deepEqual((await call(olga, 'GET', '/keys')).json, { keys: ['product-library:v1:salt', 'settings'] });
assert.deepEqual((await call(eddie, 'GET', '/keys')).json, { keys: ['settings'] });
await ok(remove(eddie, 'settings'));
assert.equal((await get(eddie, 'settings')).found, false);
assert.equal((await get(olga, 'settings')).found, true);
await refused(put(eddie, 'k'.repeat(299), 1), 400);

// Each has a chat of their own. An admin starts with the one from the machine itself, and does not change it.
const chat = (text: string) => ({ messages: [text], llm: [] });
assert.equal((await get(eddie, `chat:${id}`)).found, false);
assert.deepEqual((await get(root, `chat:${id}`)).value, chat('of the operator'));
await ok(put(root, `chat:${id}`, chat('root')));
await ok(put(boss, `chat:${id}`, chat('boss')));
await ok(put(eddie, `chat:${id}`, chat('eddie')));
assert.deepEqual((await Promise.all([root, boss, eddie].map((caller) => get(caller, `chat:${id}`)))).map(({ value }) => value.messages[0]), ['root', 'boss', 'eddie']);
await ok(remove(boss, `chat:${id}`));
assert.equal((await get(boss, `chat:${id}`)).found, false, 'a deleted chat does not turn into the old one');
assert.deepEqual((await getStoredEntry(`chat:${id}`)).value, chat('of the operator'));

// A new session of the agent clears the chat of whoever starts it only.
await refused(post(olga, '/agent-session/rotate', { projectId: id }));
const { value: { generation } } = await ok(post(root, '/agent-session/rotate', { projectId: id }));
assert.equal((await get(root, `agent-session-chat:${id}:${generation}`)).found, false);
assert.deepEqual((await get(eddie, `agent-session-chat:${id}:${generation}`)).value, { ...chat('eddie'), sessionGeneration: generation });
assert.equal((await get(eddie, `agent-session-generation:${id}`)).value.generation, generation);
// While the agent works, nobody can clear its session.
const runtimeKey = `agent-session-runtime:${id}:${generation}`;
const runtime = {
  version: 1, revision: 1, projectId: id, durability: 'local-sidecar', updatedAt: 1, sessionGeneration: generation, approvals: [], checkpoints: [], artifacts: [],
  runs: [{
    version: 1, runId: 'run', projectId: id, status: 'running', createdAt: 1, updatedAt: 1, askOnly: false,
    userInputPreview: '', userInputDigest: '0'.repeat(64), events: [], artifactIds: [], checkpointIds: [], proposalIds: [],
  }],
};
await refused(post(eddie, '/agent-runtime/write', { operation: 'agent-runtime-write', key: runtimeKey, expectedRevision: null, value: runtime }));
await ok(post(root, '/agent-runtime/write', { operation: 'agent-runtime-write', key: runtimeKey, expectedRevision: null, value: runtime }));
assert.equal((await get(root, runtimeKey)).found, true);
assert.equal((await get(eddie, runtimeKey)).found, false, 'members see nothing of the agent');
const blocked = await refused(post(root, '/agent-session/rotate', { projectId: id }), 409);
assert.deepEqual([blocked.code, blocked.run.runId], ['agent_session_clear_blocked', 'run']);

// Comments and jobs: two people have the same list open, and each saves it whole.
{
  const key = `review:${id}`;
  const comment = (name: string, text = name) => ({ id: name, text });
  await ok(put(olga, key, [comment('a'), comment('b')]));
  const [first, second] = await Promise.all([get(olga, key), get(eddie, key)]);
  assert.deepEqual(first, second);
  await Promise.all([
    ok(put(olga, key, [comment('a', 'changed'), comment('b'), comment('olga')], first.value)),
    ok(put(eddie, key, [comment('a'), comment('eddie')], second.value)), // Removed b.
  ]);
  const { value } = await get(olga, key);
  assert.deepEqual([...value].sort((left, right) => (left.id < right.id ? -1 : 1)), [comment('a', 'changed'), comment('eddie'), comment('olga')]);
  // Eddie still has the old "a", and does not know of "olga".
  await ok(put(eddie, key, [comment('a'), comment('eddie', 'more')], [comment('a'), comment('eddie')]));
  assert.deepEqual((await get(olga, key)).value.map(({ id: name, text }: { id: string; text: string }) => `${name}: ${text}`).sort(), ['a: changed', 'eddie: more', 'olga: olga']);
  // Olga has the list open in two windows, and each knows only what it wrote itself.
  const before = (await get(olga, key)).value as object[];
  await ok(put(olga, key, [...before, comment('desk')], before));
  await get(olga, key); // The first window reads it again, which is no news for the second.
  await ok(put(olga, key, [...before, comment('laptop')], before));
  assert.deepEqual((await get(olga, key)).value.slice(-2).map(({ id: name }: { id: string }) => name).sort(), ['desk', 'laptop']);
  await refused(remove(olga, key));
  await refused(put(eddie, key, { no: 'list' }), 400);
  await refused(put(vera, key, []));

  const jobs = `jobs:${id}`;
  await ok(put(root, jobs, [{ operationId: 'one' }]));
  await ok(put(boss, jobs, [{ jobId: 'two' }, { unknown: 1 }, { unknown: 2 }]));
  assert.equal((await get(root, jobs)).value.length, 4);
}

// Searching needs a project, unless it is an admin. The index has the operator's chats as well.
{
  await setStoredEntry(`chat:${id}`, { messages: [{ id: 'm', role: 'user', text: 'zebra zebra' }], llm: [] });
  const hits = async (caller: WebUser, query: string) => (await ok(call(caller, 'GET', `/search?${query}`))).hits as Array<{ kind: string }>;
  assert.deepEqual((await hits(root, 'q=zebra')).map(({ kind }) => kind), ['chat']);
  assert.deepEqual(await hits(eddie, `q=zebra&project=${id}`), []);
  await refused(call(eddie, 'GET', '/search?q=zebra'), 400);
  await refused(call(eddie, 'GET', `/search?q=zebra&project=${secret}`));
  await refused(call(eddie, 'GET', '/search?q='), 400);
  await refused(post(eddie, '/hybrid-search', { query: 'zebra' }), 400);
  await refused(post(eddie, '/hybrid-search', { query: 'zebra', projectId: secret }));
  assert.deepEqual(await ok(post(eddie, '/hybrid-search', { query: 'zebra', projectId: id })), { hits: [] });
  await refused(post(vera, '/semantic-vectors/clear', { scopeId: id }));
  const vector = Array.from({ length: 512 }, (_, index) => (index ? 0 : 1));
  await refused(post(eddie, '/semantic-vectors/search', { scopeId: secret, queryVector: vector, limit: 1 }));
  const samples = [{ assetId: 'asset', sampleTime: 2, vector }];
  await refused(post(vera, '/semantic-vectors/upsert', { scopeId: id, assetId: 'asset', samples }));
  await ok(post(eddie, '/semantic-vectors/upsert', { scopeId: id, assetId: 'asset', samples }));
  const [found] = await ok(post(vera, '/semantic-vectors/search', { scopeId: id, queryVector: vector, limit: 1 }));
  assert.deepEqual([found.assetId, found.sampleTime], ['asset', 2]);
}

// For good, only from the trash and only by an owner. Everything of everybody goes with it.
{
  await refused(post(eddie, '/project/purge', { projectId: id }));
  await refused(post(olga, '/project/purge', { projectId: id }), 409);
  await withAtomicProjectStore((store) => {
    const projects = store.readEntry('projects').value as JsonObject[];
    store.writeEntry('projects', projects.map((project) => (project.id === id ? { ...project, deletedAt: Date.now() } : project)));
  });
  assert.equal((await getStoredEntry(`web-own:${id}:${eddie.id}:chat`)).found, true);
  await ok(post(olga, '/project/purge', { projectId: id }));
  for (const key of [`project:${id}`, `web-own:${id}:${eddie.id}:chat`, `review:${id}`]) assert.equal((await getStoredEntry(key)).found, false, key);
  assert.equal(accounts.roleIn(olga, id), null);
  assert.deepEqual((await get(olga, 'projects')).value, []);
  await refused(post(root, '/project/purge', { projectId: id }), 404);
}

server.close();
console.log('web project store verify: ok');
