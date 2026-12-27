// Every route that the editor's own server registers, asked for through the web listener: each is in
// the table or closed, members and viewers get nothing that is for admins, and no answer has a secret.
import { OPERATOR_TOKEN, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ViteDevServer } from 'vite';
import { SERVER_STORAGE_PATH } from '../../shared/hosted-editor.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { savedSettings } from '../headless/provider-keys.ts';
import { getKey, KEY_NAMES, seedKeystore } from '../keystore.ts';
import { serverPlugins } from '../plugins/index.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { MOUNTED } from './mount.ts';
import { routeTable } from './routes.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

const PROVIDER_KEY = 'canary-5b1e0f7a93';
seedKeystore(Object.fromEntries(KEY_NAMES.filter((name) => /_(?:KEY|TOKEN)$/.test(name)).map((name) => [name, PROVIDER_KEY])));
// Whatever would go out by mistake ends at a port where nothing listens.
process.env.HTTPS_PROXY = process.env.HTTP_PROXY = 'http://127.0.0.1:1';
await initializeSqliteProjectStore();

/** Closed for everybody. A new plugin fails this verify until somebody decides whether the web gets it. */
const LEFT_OUT = [
  'cross-origin-isolation', // The gate sets these headers on every answer.
  'project-store', // The web has its own.
  'local-media', 'export-destination', 'export-media-sources', 'mobile-upload', 'resource-preview',
].map((name) => `openchatcut-${name}`);
/** Of plugins that run here for another reason. */
const CLOSED = ['/api/external-agent', '/api/external-mcp/mcp', '/upload/list'];
/** Registered without a path. */
const PATHLESS: Readonly<Record<string, string>> = {
  'openchatcut-asr-models': '/api/asr-models',
  'openchatcut-model-packs': '/api/model-packs',
};

const quiet = { info() {}, warn() {}, error() {} };
const registered: { readonly plugin: string; readonly path: string }[] = [];
const plugins = serverPlugins({ projectStoreHttp: true });
assert.deepEqual(plugins.map(({ name }) => name).filter((name) => !MOUNTED.has(name)).sort(), LEFT_OUT.sort());
for (const { name, configureServer } of plugins) {
  const use = (path: unknown) => {
    const at = typeof path === 'string' ? path : PATHLESS[name];
    if (at && at !== '/') registered.push({ plugin: name, path: at });
    else assert(['openchatcut-request-shape-gate', 'openchatcut-cross-origin-isolation'].includes(name), `${name} has a route without a path`);
  };
  await (configureServer as (server: ViteDevServer) => unknown)(
    { middlewares: { use }, httpServer: null, config: { logger: quiet } } as unknown as ViteDevServer);
}
assert(registered.length > 60, `only ${registered.length} routes were found`);

const accounts = new TestAccounts();
const admin = accounts.add('admin', true);
const member = accounts.add('member');
const viewer = accounts.add('viewer');
accounts.roles.set('id-member p1', 'owner').set('id-viewer p1', 'viewer');
const parts = {
  api: createHeadlessApi(), accounts, sessionToken,
  handleLogin: async () => false,
  handleProjectStore: async (_call: unknown, res: import('node:http').ServerResponse) => void res.end('{"own":true}'),
  mediaRoutes: [],
};
const console_ = { log: console.log, error: console.error, warn: console.warn };
Object.assign(console, { error() {}, warn() {} });
const server = await createWebServer({ ...parts, origin: ORIGIN, distDir: DIST });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = webClient((server.address() as AddressInfo).port);

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const table = routeTable(parts);
/** What is for everybody who is logged in. */
const FOR_ALL = /^\/api\/(?:project-store|system-fonts)$/;
/** Asks a provider or starts a program. */
const GOES_OUT = /^\/(?:llm|assemblyai|api\/(?:hf-proxy|stock-search|codex|copilot|claude-code|import-url|xai-oauth))/;
let asked = 0;

await Promise.all(registered.map(async ({ plugin, path }) => {
  const isOpen = (method: string, at: string) => table.some((policy) => policy.methods.includes(method) && policy.path.test(at));
  const isClosed = LEFT_OUT.includes(plugin) || CLOSED.includes(path);
  if (!FOR_ALL.test(path)) assert.equal(METHODS.some((method) => isOpen(method, path)), !isClosed, `${path} of ${plugin}`);
  for (const at of [path, `${path}/x`]) {
    for (const method of METHODS) {
      const options = { method, ...(method === 'POST' || method === 'PUT' ? { body: {} } : {}) };
      for (const token of [member, viewer]) {
        const { status } = await call(at, { ...options, token });
        if (!FOR_ALL.test(path)) assert.equal(status, 403, `${method} ${at} as ${token}`);
        asked += 1;
      }
      const isAnswered = isOpen(method, at) && method === 'GET' && !GOES_OUT.test(at);
      if (isOpen(method, at) && !isAnswered) continue;
      const { status, text, headers } = await call(at, { ...options, token: admin });
      asked += 1;
      if (!isOpen(method, at)) assert.equal(status, 403, `${method} ${at} as admin`);
      const all = text + JSON.stringify(headers);
      assert(!all.includes(PROVIDER_KEY) && !all.includes(OPERATOR_TOKEN), `${method} ${at} gives a secret away`);
      assert.match(headers['cache-control'] ?? '', /private|no-store|no-cache/, `${method} ${at} may be cached for others`);
    }
  }
}));

// These hand out the operator's token on the desktop, or work on the machine of whoever asks.
for (const path of ['bootstrap', 'connect-client', 'jianying-export', 'register', 'import-token']) {
  const answer = await call(`/api/external-agent/${path}`, { token: admin, body: {}, headers: { 'x-openchatcut-editor-bootstrap': '1' } });
  assert.equal(answer.status, 403, path);
}

// The settings: an admin sees which keys there are and saves one, but not where the server keeps its files.
const settings = await call('/api/keys', { token: admin });
assert.equal(settings.json.keys.LLM_ANTHROPIC_API_KEY.configured, true);
const saved = await call('/api/keys', { token: admin, body: { LLM_ANTHROPIC_API_KEY: `${PROVIDER_KEY}-new` } });
assert.equal(saved.status, 200, saved.text);
assert(!saved.text.includes(PROVIDER_KEY));
assert.equal(getKey('LLM_ANTHROPIC_API_KEY'), `${PROVIDER_KEY}-new`, 'the route behind the gate got the body');
for (const name of ['AGENT_IMPORT_ROOTS', 'MEDIA_DIR', 'OPENCHATCUT_DATA_DIR']) {
  const { status, json } = await call('/api/keys', { token: admin, body: { LLM_ANTHROPIC_API_KEY: 'x', [name]: '/' } });
  assert.deepEqual([status, json.code], [403, 'forbidden'], name);
}
assert.equal(getKey('LLM_ANTHROPIC_API_KEY'), `${PROVIDER_KEY}-new`);
// The R2 bucket for the media is a setting like those of the providers, and as secret.
const bucket = { R2_ACCOUNT_ID: 'account', R2_ACCESS_KEY_ID: `${PROVIDER_KEY}-id`, R2_SECRET_ACCESS_KEY: `${PROVIDER_KEY}-secret`, R2_BUCKET: 'media' };
assert.equal((await call('/api/keys', { token: member, body: bucket })).status, 403);
const withBucket = await call('/api/keys', { token: admin, body: bucket });
assert.deepEqual([withBucket.status, withBucket.json.keys.R2_SECRET_ACCESS_KEY.configured, getKey('R2_BUCKET')], [200, true, 'media']);
assert(!withBucket.text.includes(PROVIDER_KEY) && !(await call('/api/keys', { token: admin })).text.includes(PROVIDER_KEY));
assert.deepEqual(savedSettings().R2_SECRET_ACCESS_KEY, `${PROVIDER_KEY}-secret`, 'the next start has it too');
assert.equal((await call('/api/keys/test', { token: admin, body: { page: 'storage/r2', overrides: { R2_BUCKET: '' } } })).status, 200);
// Testing a folder makes it, unless the environment says where the library is.
delete process.env.OPENCHATCUT_DATA_DIR;
const folder = join(TEST_ROOT, 'made-by-a-test');
const tested = await call('/api/keys/test', { token: admin, body: { page: 'storage/projects', overrides: { OPENCHATCUT_DATA_DIR: folder } } });
assert.deepEqual([tested.status, existsSync(folder)], [403, false], tested.text);
assert.equal((await call('/api/keys/test', { token: admin, body: { page: 'llm/anthropic', overrides: { LLM_ANTHROPIC_API_KEY: '' } } })).status, 200);

// Where the server keeps its files is nobody else's business.
assert.equal((await call(SERVER_STORAGE_PATH, { token: member })).status, 403);
assert.equal((await call(SERVER_STORAGE_PATH, { token: member, body: { projects: null, media: null } })).status, 403);

// A path that the table and the routes behind it could read in two ways.
for (const path of [
  '/api/skills/../external-agent/bootstrap', '/api/skills/%2e%2e/keys', '//api/keys', '/api//keys', '/api%2fkeys', '/api/keys%00',
  '/api\\keys', '/API/keys', '/api/keys/', '/api/asr-modelsX', '/exportx', 'http://127.0.0.1/api/keys', '*',
]) assert.equal((await call(path, { token: admin })).status, 403, path);

server.close();
server.closeAllConnections();
Object.assign(console, console_);
console.log(`routes.verify: ${registered.length} routes, ${asked} requests`);
process.exit();
