// The web listener in front of the real headless API: who gets in, what a page and an upload look like
// from outside, how open answers end, and the calls that agents of this server make to it.
import { createTestProject, OPERATOR_TOKEN } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateText } from 'ai';
import { HOSTED_META } from '../../shared/hosted-editor.ts';
import { createServerLanguageModel } from '../agent-runs/model.ts';
import { API_PREFIX, defineOperation } from '../headless/contract.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { OPERATIONS } from '../headless/registry.ts';
import { seedKeystore } from '../keystore.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import type { RoutePolicy } from './contract.ts';
import { createGate } from './gate.ts';
import { principalFor } from './principal.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient, type Call } from './test-web.ts';
import { USER_HEADER } from '../../shared/hosted-editor.ts';

const errors: string[] = [];
console.error = (...line: unknown[]) => { errors.push(line.map(String).join(' ')); };

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

// Stands for a provider of models.
const PROVIDER_KEY = 'canary-c41d77e2a0';
const provided: IncomingMessage['headers'][] = [];
const provider = createServer((req, res) => {
  provided.push(req.headers);
  req.resume();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'x', type: 'message', role: 'assistant', model: 'model-1', content: [{ type: 'text', text: 'Hello.' }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  }));
});
seedKeystore({
  LLM_PROVIDER: 'anthropic', LLM_ANTHROPIC_API_KEY: PROVIDER_KEY, LLM_ANTHROPIC_BASE_URL: `http://127.0.0.1:${await listen(provider)}/v1`,
});
await initializeSqliteProjectStore();

const own = await createTestProject('Own');
const foreign = await createTestProject('Foreign');
const accounts = new TestAccounts();
const admin = accounts.add('admin', true, 'Ana "&$&" <b>');
const member = accounts.add('member');
const viewer = accounts.add('viewer');
accounts.roles.set(`id-member ${own.id}`, 'editor').set(`id-viewer ${own.id}`, 'viewer');

const endless = async (_call: unknown, res: ServerResponse) => { res.write('first'); };
const mediaRoutes: readonly RoutePolicy[] = [
  { methods: ['GET'], path: /^\/media\/stream$/, authorize: () => [own.id], handle: endless },
];
const api = createHeadlessApi([
  ...OPERATIONS.filter(({ name }) => name !== 'watch_project'),
  // Answers only when its caller is gone.
  defineOperation<{ projectId: string }>({
    name: 'watch_project', description: 'Waits.', scope: 'read', access: 'project', mutates: false,
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false },
    run: (_args, { signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve({}), { once: true }); }),
  }),
]);
const server = await createWebServer({
  origin: ORIGIN, distDir: DIST, accounts, api, sessionToken, mediaRoutes,
  handleLogin: async (req, res) => {
    if (req.url !== '/login') return false;
    res.end('the login page');
    return true;
  },
  handleProjectStore: async ({ body, session }, res) => void res.end(JSON.stringify({ body, login: session.user.login })),
});
const port = await listen(server);
const call = webClient(port);
const status = async (path: string, options?: Call) => (await call(path, options)).status;
const operation = (name: string, body: object, token: string) => call(`${API_PREFIX}/${name}`, { token, body });

// The address. A name that somebody else points here, or a proxy that drops the name, gets nothing.
for (const host of ['evil.example', 'edit.example:5200', `127.0.0.1:${port}`, 'localhost']) {
  assert.equal(await status('/login', { headers: { host } }), 403, host);
  assert.equal(await status('/api/keys', { token: admin, headers: { host } }), 403, host);
}

// Without a session there is only the login. A browser is sent there, a script hears 401.
const page = { accept: 'text/html,*/*' };
assert.equal((await call('/login')).text, 'the login page');
const redirect = await call('/', { headers: page });
assert.deepEqual([redirect.status, redirect.headers.location, redirect.text], [302, '/login', '']);
assert.equal((await call('/?ui=handheld&next=//evil.example', { headers: page })).headers.location, '/login?ui=handheld');
for (const path of ['/', '/assets/index-abcd1234.js', '/api/keys', '/api/project-store', `${API_PREFIX}/list_projects`, '/nothing']) {
  assert.equal(await status(path), 401, path);
  assert.equal(await status(path, { token: 'token-of-nobody' }), 401, path);
}

// The page says who is logged in, also when its path is written differently, and always anew.
for (const path of ['/', '/index.html', '/%69ndex.html', '/?from=mail']) {
  const { text, headers } = await call(path, { token: admin, headers: page });
  const [, content] = new RegExp(`<head><meta name="${HOSTED_META}" content="([^"]*)"><script`).exec(text) ?? assert.fail(`${path}: ${text}`);
  const read = content!.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
  assert.deepEqual(JSON.parse(read), { user: { id: 'id-admin', login: 'admin', name: 'Ana "&$&" <b>', isAdmin: true } });
  assert.equal(headers['cache-control'], 'private, no-store');
  assert.deepEqual([headers['cross-origin-opener-policy'], headers['cross-origin-embedder-policy']], ['same-origin', 'credentialless']);
}
const script = await call('/assets/index-abcd1234.js', { token: member });
assert.deepEqual([script.text, script.headers['content-type'], script.headers['cache-control']], ['export {};', 'text/javascript', 'private, max-age=31536000, immutable']);
for (const path of ['/../outside.txt', '/..%2foutside.txt', '/%2e%2e/outside.txt', '/assets/..%5c..%5coutside.txt', '/media/uploads/old.png', '/%6dedia/uploads/old.png', '/%2fmedia/uploads/old.png', '/%2e%2fmedia/uploads/old.png', '/assets', '/%zz', '/nothing']) {
  assert.equal(await status(path, { token: member }), 403, path);
}

// Other sites may link to the editor, and that is all they can do with the cookie of a visitor.
assert.equal(await status('/', { token: admin, headers: { 'sec-fetch-site': 'cross-site' } }), 200);
for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'null' }]) {
  assert.equal(await status('/api/keys', { token: admin, headers }), 403, JSON.stringify(headers));
  assert.equal(await status('/api/keys', { token: admin, body: {}, headers }), 403, JSON.stringify(headers));
}
assert.equal(await status('/api/keys', { token: admin, body: {}, headers: { origin: null } }), 403);
assert.equal(await status('/api/keys', { token: admin, body: {} }), 200);

// The project store gets the body that the gate has read.
assert.deepEqual((await call('/api/project-store/entry', { token: member, method: 'PUT', body: { a: 1 } })).json, { body: { a: 1 }, login: 'member' });
assert.equal(await status('/api/project-store/entry', { token: member, method: 'PUT', body: '[1]' }), 400);
assert.equal(await status('/api/project-store/entry', { token: member, method: 'PUT', body: '{}', headers: { 'content-type': 'text/plain' } }), 415);

// The headless API: in their own projects, with their role, and nothing of the server.
assert.equal((await operation('read_timeline', { projectId: own.id }, viewer)).status, 200);
assert.equal((await operation('read_timeline', { projectId: foreign.id }, admin)).status, 200);
const refusals: ReadonlyArray<readonly [string, object, string]> = [
  ['read_timeline', { projectId: foreign.id }, member],
  ['read_timeline', { projectId: 'no-such-project' }, member],
  ['save_version', { projectId: own.id, name: 'x' }, viewer],
  ['start_export', { projectId: own.id }, viewer],
  ['get_service_status', {}, member],
  ['list_media', {}, member],
  ['not_an_operation', {}, member],
  ['mcp', {}, admin],
];
for (const [name, args, token] of refusals) {
  const { status: code, json } = await operation(name, args, token);
  assert.deepEqual([code, json.error.code], [403, 'forbidden'], `${name} as ${token}`);
}
assert.equal(await status(`${API_PREFIX}/operations`, { token: admin }), 403);
assert.equal((await operation('list_projects', {}, admin)).json.result.projects.length, 2);
assert.deepEqual((await operation('list_projects', {}, member)).json.result.projects.map(({ id }: { id: string }) => id), [own.id], 'only their own');
assert.equal(await status(`${API_PREFIX}/list_projects`, { token: member, body: {}, headers: { [USER_HEADER]: 'id-member' } }), 200);
assert.equal(await status(`${API_PREFIX}/list_projects`, { token: member, body: {}, headers: { [USER_HEADER]: 'id-admin' } }), 401, 'the page of an earlier login');
const key = { authorization: `Bearer ${OPERATOR_TOKEN}` };
assert.equal(await status(`${API_PREFIX}/list_projects`, { body: {}, headers: key }), 401, 'a key is not a login');
assert.equal(await status('/api/external-mcp/mcp', { token: admin, body: {}, headers: key }), 403);
const record = '00000000-0000-4000-8000-000000000001';
for (const [project, expected] of [[own.id, 404], [foreign.id, 403]] as const) {
  assert.equal(await status(`${API_PREFIX}/artifacts/${project}/${record}`, { token: viewer }), expected);
  assert.equal(await status(`${API_PREFIX}/uploads/${project}/${record}?offset=0`, {
    token: member, method: 'PUT', body: 'bytes', headers: { 'content-type': 'application/octet-stream' },
  }), expected);
}
const created = (await operation('create_project', { name: 'New' }, viewer)).json.result.projectId;
assert.equal(accounts.roles.get(`id-viewer ${created}`), 'owner');
assert.equal((await operation('save_version', { projectId: created, name: 'x' }, viewer)).status, 200);
assert.deepEqual(principalFor(accounts.sessionFor(viewer)!, accounts).scopes, ['create', 'read'], 'no project, no other right');
// An approval can spend money, so not even who owns the project gives it.
assert.equal((await operation('approve_action', { projectId: created, approvalId: '00000000-0000-4000-8000-000000000001' }, viewer)).status, 403);

// Whoever loses access while the body is on its way does not get the answer.
const lateMember = accounts.add('late');
accounts.roles.set(`id-late ${own.id}`, 'editor');
for (const path of [`${API_PREFIX}/read_timeline`, '/api/project-store/entry']) {
  accounts.add('late');
  const late = call(path, { token: lateMember, body: { projectId: own.id }, after: sleep(200).then(() => accounts.sessions.delete(lateMember)) });
  assert.equal((await late).status, 401, path);
}

// Open answers end soon after the session or the role, and only those.
async function held(token: string, path: string, body?: object): Promise<{ open: boolean }> {
  const begun = Promise.withResolvers<void>();
  const state = { open: true };
  void call(path, { token, body, onAnswer: () => begun.resolve() }).catch(() => undefined).then(() => { state.open = false; });
  await (body ? sleep(300) : begun.promise); // An operation that waits has not begun to answer.
  return state;
}
const watch = `${API_PREFIX}/watch_project`;
const leaver = accounts.add('leaver');
const demoted = accounts.add('demoted');
const formerAdmin = accounts.add('former', true);
accounts.roles.set(`id-leaver ${own.id}`, 'editor').set(`id-demoted ${own.id}`, 'editor');
const [kept, ...cut] = await Promise.all([
  held(member, '/media/stream'),
  held(leaver, '/media/stream'), held(leaver, watch, { projectId: own.id }),
  held(demoted, '/media/stream'), held(demoted, watch, { projectId: own.id }),
  held(formerAdmin, watch, { projectId: own.id }),
]);
await sleep(2500);
assert([kept, ...cut].every(({ open }) => open), 'nobody lost anything yet');
accounts.sessions.delete(leaver);
accounts.roles.set(`id-demoted ${own.id}`, 'viewer');
accounts.add('former', false);
await sleep(3000);
assert.deepEqual(cut.map(({ open }) => open), cut.map(() => false), 'open 3 seconds after the revocation');
assert(kept.open);

// An agent run of this server calls its model through the listener it came from. No other program can.
const local = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-openchatcut-provider': 'anthropic' };
const model = createServerLanguageModel('anthropic', 'model-1', 'chat', local.origin);
assert.equal((await generateText({ model, prompt: 'Hi' })).text, 'Hello.');
assert.equal(provided.length, 1);
assert.equal(provided[0]!['x-api-key'], PROVIDER_KEY);
const message = { model: 'model-1', max_tokens: 1, messages: [] };
assert.equal(await status('/llm/messages', { body: message, headers: local }), 403);
assert.equal(await status('/llm/messages', { body: message, headers: { ...local, 'x-openchatcut-own-call': 'a'.repeat(43) } }), 403);
assert.equal(await status('/llm/messages', { token: member, body: message }), 403);
assert.equal(provided.length, 1);
const asked = await call('/llm/messages', { token: admin, body: message, headers: { 'x-forwarded-for': '192.0.2.1', 'cf-connecting-ip': '192.0.2.1' } });
assert.equal(asked.status, 200, asked.text);
assert(!asked.text.includes(PROVIDER_KEY));
for (const headers of provided) {
  const names = Object.keys(headers).join();
  assert.doesNotMatch(names, /cookie|own-call|origin|forwarded|cf-/, 'the provider learns nothing about the listener');
}

// Claude Code gets its tools with the operator's token, as on the service's first address.
const initialize = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'verify', version: '1' } },
};
const mcp = { host: `127.0.0.1:${port}`, origin: null, 'sec-fetch-site': null, accept: 'application/json, text/event-stream' };
assert.equal(await status('/api/external-mcp/mcp', { body: initialize, headers: { ...mcp, ...key } }), 200);
for (const headers of [{}, { authorization: 'Bearer wrong' }, { ...key, origin: `http://127.0.0.1:${port}` }, { ...key, 'x-forwarded-for': '192.0.2.1' }]) {
  assert.equal(await status('/api/external-mcp/mcp', { body: initialize, headers: { ...mcp, ...headers } }), 403, JSON.stringify(Object.keys(headers)));
}

// What the routes behind the gate see of a request, also of one whose body the gate has read.
const readAgain = async (req: IncomingMessage) => Buffer.concat(await req.toArray()).toString();
const gate = createServer(createGate({
  origin: ORIGIN, accounts, sessionToken, handleLogin: async () => false, sendEditorFile: async () => false, answerKey: async () => false,
  routes: [
    { methods: ['POST'], path: /^\/read$/, json: true, authorize: ({ body }) => { assert.equal(body?.a, 1); return []; } },
    { methods: ['POST'], path: /^\/stream$/, authorize: () => [] },
  ],
  forward: async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    const body = await readAgain(req);
    await sleep(50); // A request whose body is read must not count as gone.
    res.end(JSON.stringify({ headers: req.headers, body, aborted: req.aborted, local: req.socket.remoteAddress }));
  },
}));
const gatePort = await listen(gate);
for (const path of ['/read', '/stream']) {
  const { json, headers } = await webClient(gatePort)(path, {
    token: member, body: { a: 1 }, headers: { 'x-forwarded-for': '192.0.2.1', authorization: 'Basic eDp5', 'x-kept': 'yes' },
  });
  assert.deepEqual([json.body, json.aborted, json.local], ['{"a":1}', false, '127.0.0.1'], path);
  const { host, origin, 'sec-fetch-site': site, 'x-kept': rest, cookie, authorization, 'x-forwarded-for': address } = json.headers;
  assert.deepEqual([host, origin, site, rest], [`127.0.0.1:${gatePort}`, `http://127.0.0.1:${gatePort}`, 'same-origin', 'yes']);
  assert.deepEqual([cookie, authorization, address], [undefined, undefined, undefined]);
  assert.equal(headers['cache-control'], 'private, no-cache');
}

assert.deepEqual(errors.filter((line) => /failed/.test(line)), []);
for (const listener of [server, gate, provider]) { listener.close(); listener.closeAllConnections(); }
console.log('gate.verify: passed');
process.exit();
