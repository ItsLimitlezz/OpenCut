// Outside agents on the address of the web editor, with everything real and the MCP client that Claude Code
// and others use too. Ana owns a project and Ben another, Ben may edit Ana's, Vera may look at it.
import { createTestProject, OPERATOR_TOKEN, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AGENT_KEYS_PATH, type AgentKey, type AgentKeyScope, type AgentKeys, MAX_KEYS, MCP_PATH } from '../../shared/agent-keys.ts';
import { API_PREFIX, defineOperation } from '../headless/contract.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { activePrincipal, issueMachineKey, listMachineKeys, principalForToken } from '../headless/machine-keys.ts';
import { OPERATIONS } from '../headless/registry.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { openAccounts } from './accounts.ts';
import { openWebParts } from './parts.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, webClient, type Call } from './test-web.ts';

await initializeSqliteProjectStore();
const parts = await openWebParts(ORIGIN);
/** Tells which calls that never end have begun, and which were cut. */
const waiting = new Map<string, () => void>();
const api = createHeadlessApi([...OPERATIONS, defineOperation<{ projectId: string }>({
  name: 'get_job', description: 'Waits for ever.', scope: 'read', access: 'project', mutates: false,
  inputSchema: { type: 'object', properties: { projectId: { type: 'string' } }, required: ['projectId'], additionalProperties: false },
  run: (_args, { principal, signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({}), { once: true });
    waiting.get(principal.name)!();
  }),
})].filter(({ name }, index, all) => all.findLastIndex((other) => other.name === name) === index));
await api.start();
const server = await createWebServer({ ...parts, origin: ORIGIN, distDir: DIST, api });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const web = webClient(port);
const terminal = openAccounts(); // As `occ user`, which is another process with the same database.

async function invited(login: string, isAdmin = false) {
  const { code } = terminal.addUser({ login, isAdmin, name: login[0]!.toUpperCase() + login.slice(1) });
  const password = `password of ${login}`;
  const { headers } = await web('/invite', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams({ code, password })),
  });
  const { cookie } = { cookie: headers['set-cookie']![0]!.split(';')[0]! };
  const ask = (path: string, options: Call = {}) => web(path, { ...options, headers: { cookie, ...options.headers } });
  const change = (body: object) => ask(AGENT_KEYS_PATH, { body });
  return {
    login, cookie, ask, change,
    keys: async (): Promise<AgentKeys> => (await ask(AGENT_KEYS_PATH)).json,
    make: (scopes: readonly AgentKeyScope[], more: object = {}) => change({ action: 'create', name: 'Laptop', scopes, days: 90, password, ...more }),
    async key(scopes: readonly AgentKeyScope[], more: object = {}): Promise<{ key: AgentKey; token: string }> {
      const { status, text, json } = await this.make(scopes, more);
      assert.equal(status, 200, text);
      return json;
    },
  };
}
const [admin, ana, ben, vera] = await Promise.all([invited('admin', true), invited('ana'), invited('ben'), invited('vera')]);
const own = await createTestProject('Of Ana');
const other = await createTestProject('Of Ben');
const secret = await createTestProject('Of nobody');
terminal.grant('ana', own.id, 'owner');
terminal.grant('ben', other.id, 'owner');
terminal.grant('ben', own.id, 'editor');
terminal.grant('vera', own.id, 'viewer');

// The proxy in front: https ends there, and what arrives has the public name and the address of the client.
let from = '192.0.2.1';
const proxy = createServer((req, res) => {
  const onward = request({
    host: '127.0.0.1', port, path: req.url, method: req.method, agent: false,
    headers: { ...req.headers, host: new URL(ORIGIN).host, 'x-forwarded-for': from, 'x-forwarded-proto': 'https' },
  }, (answer) => { res.writeHead(answer.statusCode!, answer.headers); answer.pipe(res); answer.once('error', () => res.destroy()); });
  onward.once('error', () => res.destroy());
  req.pipe(onward);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const endpoint = new URL(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}${MCP_PATH}`);

const headersFor = (token: string) => ({ authorization: `Bearer ${token}` });
async function connect(token: string) {
  const client = new Client({ name: 'verify', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: headersFor(token) } }));
  const call = async (name: string, args: object = {}): Promise<{ failed: boolean; result: any; error: string }> => {
    const { isError, structuredContent } = await client.callTool({ name, arguments: { ...args } }) as { isError?: boolean; structuredContent: any };
    return { failed: isError === true, result: structuredContent, error: structuredContent.error?.message ?? '' };
  };
  return {
    client, call,
    tools: async () => (await client.listTools()).tools.map(({ name }) => name),
    async do(name: string, args: object = {}) {
      const { failed, result } = await call(name, args);
      assert.equal(failed, false, `${name}: ${JSON.stringify(result)}`);
      return result;
    },
  };
}
const move = (startFrame: number) => [{ tool: 'move_item', args: { itemId: 'item-1', startFrame } }];
const PAID = ['start_agent_run', 'continue_agent_run', 'approve_action', 'list_media', 'import_assets', 'get_service_status', 'read_service_log'];
const COSTLY = /belongs to this server.*Only an administrator/;

// What a new key is made for: it reads, and proposes what its person then decides about.
const { token: reader, key: readerKey } = await ana.key(['read', 'propose']);
{
  const agent = await connect(reader);
  const tools = await agent.tools();
  assert(tools.includes('read_timeline') && tools.includes('propose_edit') && !tools.includes('apply_edit'), String(tools));
  assert.deepEqual(tools.filter((name) => PAID.includes(name) || name === 'open_project' || name === 'approve_proposal'), []);
  assert.match(agent.client.getInstructions()!, /only propose[\s\S]*paid services/);
  assert.doesNotMatch(agent.client.getInstructions()!, /start_agent_run/);
  assert.deepEqual((await agent.do('list_projects')).projects.map(({ id }: { id: string }) => id), [own.id]);
  const { revision } = await agent.do('read_timeline', { projectId: own.id });
  assert.match((await agent.call('apply_edit', { projectId: own.id, expectedRevision: revision, edits: move(90) })).error, /needs the right "edit"/);
  const { proposal } = await agent.do('propose_edit', { projectId: own.id, expectedRevision: revision, edits: move(120), summary: 'Later' });
  assert.equal(proposal.createdBy.name, 'Ana · Laptop', 'the person and the key');
  assert.match((await agent.call('approve_proposal', { projectId: own.id, proposalId: proposal.id })).error, /needs the right "review"/);
  for (const name of PAID) assert.match((await agent.call(name, { projectId: own.id })).error, COSTLY, name);
  for (const projectId of [other.id, secret.id, 'unknown']) {
    assert.match((await agent.call('read_timeline', { projectId })).error, /no access to this project/, projectId);
  }
  // The person decides in the editor.
  const answer = await ana.ask(`${API_PREFIX}/approve_proposal`, { body: { projectId: own.id, proposalId: proposal.id } });
  assert.equal(answer.status, 200, answer.text);
}

// Ben edits in two projects, with other rights in each. A key never does more than its person may.
const { token: worker } = await ben.key(['read', 'edit', 'review', 'create']);
{
  const agent = await connect(worker);
  const listed = (await agent.do('list_projects')).projects.map(({ id }: { id: string }) => id).sort();
  assert.deepEqual(listed, [own.id, other.id].sort());
  const { revision } = await agent.do('read_timeline', { projectId: own.id });
  await agent.do('apply_edit', { projectId: own.id, expectedRevision: revision, edits: move(150) });
  // Whoever looks at the versions sees whose agent it was.
  const versions = (await ana.ask(`${API_PREFIX}/list_versions`, { body: { projectId: own.id } })).json.result.versions;
  assert.equal(versions[0].changedBy.name, 'Ben · Laptop');
  assert.match((await agent.call('reject_proposal', { projectId: own.id, proposalId: readerKey.id })).error, /needs the right "review"/, 'an editor decides nothing');
  assert.match((await agent.call('reject_proposal', { projectId: other.id, proposalId: readerKey.id })).error, /No proposal/, 'an owner does');
  const made = await agent.do('create_project', { name: 'New' });
  assert.equal((await agent.do('read_timeline', { projectId: made.projectId })).projectId, made.projectId, 'whoever creates a project owns it');
  assert.equal(terminal.listUsers().find(({ login }) => login === 'ben')!.projects.find(({ projectId }) => projectId === made.projectId)?.role, 'owner');
}

// One that is only for one project does not know the others.
{
  const { token } = await ben.key(['read', 'edit'], { projectId: other.id });
  const agent = await connect(token);
  assert.deepEqual((await agent.do('list_projects')).projects.map(({ id }: { id: string }) => id), [other.id]);
  assert.match((await agent.call('read_timeline', { projectId: own.id })).error, /limited to another project/);
  assert.equal((await ben.make(['read'], { projectId: secret.id })).status, 403);
  assert.equal((await ben.make(['read', 'create'], { projectId: other.id })).status, 400);
}

// The key of a viewer looks, whatever it was made for.
{
  const { token } = await vera.key(['read', 'edit', 'propose', 'export', 'review']);
  const agent = await connect(token);
  const tools = await agent.tools();
  assert(tools.includes('read_timeline') && !['apply_edit', 'propose_edit', 'start_export'].some((name) => tools.includes(name)));
  const { revision } = await agent.do('read_timeline', { projectId: own.id });
  for (const [name, args] of [
    ['apply_edit', { expectedRevision: revision, edits: move(90) }],
    ['propose_edit', { expectedRevision: revision, edits: move(90), summary: 'No' }],
    ['start_export', {}],
  ] as const) assert.match((await agent.call(name, { projectId: own.id, ...args })).error, /does not have it in this project/, name);
}

// A key for the paid parts is for an administrator only, and only when it was made for that.
assert.equal((await ana.make(['read', 'agent'])).status, 403);
assert.equal((await ana.make(['read', 'import'])).status, 403);
assert.equal((await admin.make(['read', 'operate' as AgentKeyScope])).status, 400);
{
  const tools = await (await connect((await admin.key(['read', 'agent'], { name: 'Boss' })).token)).tools();
  assert(tools.includes('start_agent_run') && !tools.includes('approve_action') && !tools.includes('get_service_status'));
  const plain = await connect((await admin.key(['read'])).token);
  assert.match((await plain.call('start_agent_run', { projectId: own.id })).error, /needs the right "agent"/);
}

/** One MCP request, sent as it is given. */
const send = (token: string, { headers, ...call }: Call = {}) => web(MCP_PATH, {
  body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ...call,
  headers: { origin: null, 'sec-fetch-site': null, accept: 'application/json, text/event-stream', 'x-forwarded-for': from, ...headersFor(token), ...headers },
});

// Only a key in its header opens the address, only this address, and never together with what a browser adds.
{
  const { status, headers } = await send(reader);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(headers).filter((name) => name.startsWith('access-control') || name === 'set-cookie'), []);
  const { cookie } = ana;
  for (const [expected, extra] of [
    [401, { origin: ORIGIN }], [403, { origin: 'https://evil.example' }], [403, { origin: 'null' }], [403, { cookie }], [403, { cookie: 'a=b' }],
    [403, { 'sec-fetch-site': 'cross-site' }], [403, { cookie, origin: ORIGIN, 'sec-fetch-site': 'same-origin' }],
    [403, { host: 'evil.example' }], [403, { host: `127.0.0.1:${port}` }],
  ] as ReadonlyArray<[number, Record<string, string>]>) assert.equal((await send(reader, { headers: extra })).status, expected, JSON.stringify(extra));
  assert.equal((await send(reader, { method: 'OPTIONS', body: undefined })).status, 403);
  assert.equal((await send(reader, { method: 'GET', body: undefined })).status, 405);
  const query = await web(`${MCP_PATH}?key=${reader}&access_token=${reader}`, { body: {}, headers: { origin: null, 'sec-fetch-site': null, cookie: `key=${reader}` } });
  assert.equal(query.status, 403);
  for (const path of [
    `${API_PREFIX}/operations`, `${API_PREFIX}/list_projects`, `${API_PREFIX}/open_project`, '/api/keys', AGENT_KEYS_PATH, '/api/external-mcp/mcp',
    `${MCP_PATH}/`, `${API_PREFIX}/uploads/../mcp`, `${API_PREFIX}/%6dcp`,
  ]) {
    for (const method of ['GET', 'POST']) {
      const answer = await web(path, { method, headers: { origin: null, 'sec-fetch-site': null, ...headersFor(reader) }, ...(method === 'POST' ? { body: {} } : {}) });
      assert([401, 403].includes(answer.status), `${method} ${path}: ${answer.status}`);
    }
  }
}

// The two kinds of keys do not know each other's address.
{
  const { token: ssh, key } = await issueMachineKey({ name: 'over SSH', scopes: ['read'] });
  assert.equal((await send(ssh)).status, 401);
  assert.equal((await send(OPERATOR_TOKEN)).status, 401);
  assert(await principalForToken(ssh));
  assert.equal(await principalForToken(reader), null);
  assert(!(await admin.keys()).keys.some(({ id }) => id === key.id), 'the keys of the operator are not for the web editor');
  assert.equal((await admin.change({ action: 'revoke', id: key.id })).status, 404);
}

// The bytes of a file go beside the tools, with the same rights.
{
  const { token } = await ana.key(['read', 'upload']);
  const agent = await connect(token);
  const { upload } = await agent.do('create_upload', { projectId: own.id, fileName: 'a.png', sizeBytes: 4 });
  const put = (who: string) => web(`${API_PREFIX}/uploads/${own.id}/${upload.id}?offset=0`, {
    method: 'PUT', body: Buffer.from('1234'),
    headers: { origin: null, 'sec-fetch-site': null, 'content-type': 'application/octet-stream', ...headersFor(who) },
  });
  assert.equal((await put(reader)).status, 403, 'this one was not made for uploads');
  assert.equal((await put(token)).status, 200);
  await agent.do('cancel_upload', { projectId: own.id, uploadId: upload.id });
}

// The list: everybody their own, an administrator all, and nobody a secret.
{
  const { keys, projects } = await ana.keys();
  assert(keys.length === 2 && keys.every(({ isOwn, owner }) => isOwn && owner!.login === 'ana'));
  assert.deepEqual(projects, [{ id: own.id, name: 'Of Ana', role: 'owner' }]);
  const used = keys.find(({ id }) => id === readerKey.id)!.lastUsedAt!;
  assert(used > 0 && used <= Date.now());
  const text = (await admin.ask(AGENT_KEYS_PATH)).text;
  assert(text.includes(readerKey.id) && !text.includes('password') && !text.toLowerCase().includes('sha256') && !text.includes(reader.split('.')[2]!));
  const folder = join(runtimeProfile().authDir, 'machines');
  assert(folder.startsWith(TEST_ROOT));
  for (const file of readdirSync(folder)) {
    assert(!readFileSync(join(folder, file), 'utf8').includes(reader.split('.')[2]!));
    assert.equal(statSync(join(folder, file)).mode & 0o077, 0, file);
  }
  assert.equal((await ben.change({ action: 'revoke', id: readerKey.id })).status, 404, 'not the key of somebody else');
  assert.equal((await web(AGENT_KEYS_PATH)).status, 401);
}

/** A call that waits on the server. `ended` says how it ended. */
async function open(token: string, who: string, projectId: string): Promise<{ readonly ended: Promise<string> }> {
  const agent = await connect(token);
  const began = new Promise<void>((resolve) => waiting.set(who, resolve));
  const ended = agent.client.callTool({ name: 'get_job', arguments: { projectId } }).then(() => 'answered', () => 'cut');
  await began;
  return { ended };
}
const within = (ms: number, { ended }: { readonly ended: Promise<string> }) => (
  Promise.race([ended, new Promise((resolve) => { setTimeout(resolve, ms, 'open').unref(); })]));

// In the middle of a connection: another role, a revoked key, a disabled account and a new password.
{
  const [byRole, byKey, byAccount, byPassword, untouched] = await Promise.all([
    ben.key(['read'], { name: 'role' }), ben.key(['read'], { name: 'key' }), vera.key(['read'], { name: 'account' }),
    ana.key(['read'], { name: 'password' }), ben.key(['read'], { name: 'untouched' }),
  ]);
  const [role, key, account, password, kept] = await Promise.all([
    open(byRole.token, 'Ben · role', own.id), open(byKey.token, 'Ben · key', other.id), open(byAccount.token, 'Vera · account', own.id),
    open(byPassword.token, 'Ana · password', own.id), open(untouched.token, 'Ben · untouched', other.id),
  ]);
  terminal.revoke('ben', own.id);
  assert.equal((await admin.change({ action: 'revoke', id: byKey.key.id })).status, 200, 'an administrator can revoke the keys of others');
  terminal.disableUser('vera');
  terminal.resetPassword('ana');
  assert.deepEqual(await Promise.all([role, key, account, password].map((one) => within(6000, one))), ['cut', 'cut', 'cut', 'cut']);
  assert.match((await (await connect(byRole.token)).call('read_timeline', { projectId: own.id })).error, /no access/);
  await (await connect(byRole.token)).do('read_timeline', { projectId: other.id });
  for (const { token } of [byKey, byAccount, byPassword]) await assert.rejects(connect(token), /does not work any more|401/);
  assert.equal(await within(100, kept), 'open', 'nobody took anything from this one');
  // What a key started and goes on without a request asks this too.
  assert.equal(await activePrincipal(byAccount.key.id), null);
  assert.equal((await activePrincipal(untouched.key.id))?.name, 'Ben · untouched');
  terminal.enableUser('vera');
  assert(await connect(byAccount.token), 'enabling the account again brings its keys back');
  assert.equal((await admin.keys()).keys.find(({ id }) => id === byPassword.key.id)!.isBlocked, true, 'a new password does not');
  // As if the account were deleted, for which there is no command yet.
  terminal.close();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(runtimeProfile().authDir, 'accounts.sqlite'));
  db.exec("PRAGMA foreign_keys = OFF; DELETE FROM users WHERE login = 'vera'");
  db.close();
  await assert.rejects(connect(byAccount.token));
  assert.equal((await admin.keys()).keys.find(({ id }) => id === byAccount.key.id)!.owner, null);
}

// Making a key needs the password. Guesses count together with those at the login page.
{
  const count = (await listMachineKeys()).length;
  const guess = await ben.make(['read'], { password: 'wrong password' });
  assert.deepEqual([guess.status, guess.json.code], [403, 'wrong_password']);
  for (let index = 0; index < 9; index += 1) await ben.make(['read'], { password: 'wrong password' });
  assert.equal((await ben.make(['read'])).status, 429, 'now not even the right one');
  const login = await web('/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: String(new URLSearchParams({ login: 'ben', password: 'password of ben' })),
  });
  assert.equal(login.status, 429);
  assert.equal((await listMachineKeys()).length, count);
}

// Ten keys are enough for anybody, also when they are made at the same moment.
{
  const had = (await admin.keys()).keys.filter(({ isOwn }) => isOwn).length;
  const results = await Promise.all(Array.from({ length: MAX_KEYS }, () => admin.make(['read'])));
  assert.equal(results.filter(({ status }) => status === 200).length, MAX_KEYS - had, results.map(({ text }) => text).join('\n'));
  assert(results.filter(({ status }) => status !== 200).every(({ status }) => status === 409));
  assert.equal((await admin.make(['read'], { days: 3650 })).status, 400);
}

// Wrong keys are slowed down by their address. That stops neither a login from there nor a key from elsewhere.
{
  from = '192.0.2.7';
  const wrong = (index: number) => `occ1.00000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}.${'A'.repeat(43)}`;
  const { status, headers } = await send(wrong(0));
  assert.equal(status, 401);
  assert.equal(headers['www-authenticate'], 'Bearer');
  for (let index = 1; index < 30; index += 1) await send(wrong(index));
  const slowed = await send(wrong(31));
  assert.equal(slowed.status, 429);
  assert(Number(slowed.headers['retry-after']) > 0);
  const login = await web('/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': from },
    body: String(new URLSearchParams({ login: 'admin', password: 'password of admin' })),
  });
  assert.equal(login.status, 303, 'people still log in');
  from = '192.0.2.8';
  assert.equal((await send(worker)).status, 200);
  // A program that goes on with a revoked key does not shut out the other keys of the same home.
  const revoked = (await listMachineKeys()).find((key) => key.revokedAt !== undefined)!;
  assert(revoked);
  for (let index = 0; index < 40; index += 1) await send(reader); // Ana's password is another one now.
  assert.equal((await send(reader)).status, 429);
  assert.equal((await send(worker)).status, 200);
}

proxy.closeAllConnections();
server.closeAllConnections();
proxy.close();
server.close();
await api.close();
parts.accounts.close();
console.log('agent-keys verify: ok');
