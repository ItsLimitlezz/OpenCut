// `occ serve --web-origin` as a running process: which addresses and folders it takes, that the service's
// own address stays as it was, and how the web listener starts and stops with it.
import { OPERATOR_TOKEN, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { API_PREFIX } from '../server/headless/contract.ts';
import { DIST, ORIGIN, webClient } from '../server/web/test-web.ts';
import { parseCommandLine } from './args.ts';
import { webFlags } from './commands/serve-web.ts';
import { UsageError } from './errors.ts';

const flags = (...argv: string[]) => webFlags(parseCommandLine(['serve', ...argv]));
const web = ['--web-dir', DIST, '--web-origin'];
assert.equal(flags(), undefined);
assert.deepEqual(flags(...web, ORIGIN), { origin: ORIGIN, port: 5200, distDir: DIST });
assert.deepEqual(flags(...web, 'http://localhost:5200/', '--web-port', '0'), { origin: 'http://localhost:5200', port: 0, distDir: DIST });
const refused: ReadonlyArray<readonly [RegExp, ...string[]]> = [
  [/needs? --web-origin/, '--web-port', '5200'],
  [/needs? --web-origin/, '--web-dir', DIST],
  ...['http://edit.example', 'https://edit.example/app', 'https://me@edit.example', 'edit.example', 'ftp://localhost', 'http://localhost.example']
    .map((origin) => [/must be the https address/, ...web, origin] as const),
  [/--web-port must be/, ...web, ORIGIN, '--web-port', '70000'],
  [/no built editor.*npm run build/, '--web-origin', ORIGIN, '--web-dir', TEST_ROOT],
];
for (const [message, ...argv] of refused) {
  assert.throws(() => flags(...argv), (error: Error) => error instanceof UsageError && message.test(error.message), argv.join(' '));
}
process.env.OPENCHATCUT_EDITOR_URL = 'https://editor.example';
assert.throws(() => flags(...web, ORIGIN), /OPENCHATCUT_EDITOR_URL/);
delete process.env.OPENCHATCUT_EDITOR_URL;

// The service itself, with one person who has an account. The start-up check wants models that a checkout lacks.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
const CLOSED = join(TEST_ROOT, 'closed');
const PARTS = `
  import { writeFileSync } from 'node:fs';
  import { sessionToken, TestAccounts } from ${JSON.stringify(import.meta.resolve('../server/web/test-web.ts'))};
  export async function openWebParts(origin) {
    const accounts = new TestAccounts();
    accounts.add('admin', true);
    accounts.close = () => writeFileSync(${JSON.stringify(CLOSED)}, origin);
    return {
      accounts, sessionToken, mediaRoutes: [
        { methods: ['GET'], path: /^\\/media\\/stream$/, authorize: () => [], handle: async (_call, res) => void res.write('first') },
      ],
      handleLogin: async () => false, handleProjectStore: async (_call, res) => void res.end('{}'),
    };
  }`;
writeFileSync(PRELOAD, `
  import { registerHooks } from 'node:module';
  const stubs = {
    '/cli/commands/doctor.ts': 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;',
    '/server/web/parts.ts': ${JSON.stringify(PARTS)},
  };
  registerHooks({ load: (url, context, next) => {
    const stub = Object.keys(stubs).find((path) => url.includes(path));
    return stub ? { format: 'module', shortCircuit: true, source: stubs[stub] } : next(url, context);
  } });
`);
const settingsFile = process.env.OPENCHATCUT_SETTINGS_FILE!;
mkdirSync(dirname(settingsFile), { recursive: true });
writeFileSync(settingsFile, 'LLM_ANTHROPIC_API_KEY=saved-in-the-editor\nMEDIA_DIR=/elsewhere\n');

const services = new Set<ChildProcess>();
process.on('exit', () => services.forEach((service) => service.kill('SIGKILL')));
function serve(...args: string[]) {
  const service = spawn(process.execPath, [
    '--import', 'tsx', '--import', PRELOAD, join(import.meta.dirname, 'main.ts'), 'serve', '--port', '0', '--json', ...args,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  services.add(service);
  let errors = '';
  service.stderr.on('data', (chunk) => { errors += chunk; });
  const ended = once(service, 'close').then(([status]) => ({ status: status as number, errors }));
  const ready = (async () => {
    let output = '';
    for await (const chunk of service.stdout.iterator({ destroyOnReturn: false })) {
      output += chunk;
      if (output.endsWith('}\n')) return JSON.parse(output) as { origin: string; web?: string };
    }
    throw new Error(`the service did not start: ${errors}`);
  })();
  return { service, ready, ended };
}

const portOf = (origin: string | undefined) => Number(new URL(origin!).port);
const taken = createServer().listen(0, '127.0.0.1');
await once(taken, 'listening');
const conflict = serve(...web, ORIGIN, '--web-port', String((taken.address() as AddressInfo).port));
await assert.rejects(conflict.ready);
const { status, errors } = await conflict.ended;
assert.equal(status, 1);
assert.match(errors, /Cannot listen on port \d+ for the web editor.*--web-port/);
taken.close();

// It gave the library back, so the next one starts.
const { service, ready, ended } = serve(...web, ORIGIN, '--web-port', '0');
const { origin, web: address } = await ready;
const editor = webClient(portOf(address));
const token = 'token-admin';
assert.match((await editor('/', { token })).text, /openchatcut-hosted/);
assert.equal((await editor(`${API_PREFIX}/list_projects`, { token, body: {} })).status, 200);
const settings = (await editor('/api/keys', { token })).json;
assert.equal(settings.keys.LLM_ANTHROPIC_API_KEY.configured, true, 'a key that was saved in the editor is there after a restart');
assert.equal(settings.models.MEDIA_DIR, '');

// The first address knows nothing of all this.
const operator = webClient(portOf(origin));
const direct = { host: new URL(origin).host, origin: null, 'sec-fetch-site': null };
assert.equal((await operator('/', { token, headers: direct })).status, 404);
assert.equal((await operator('/api/keys', { token, headers: direct })).status, 404);
assert.equal((await operator(`${API_PREFIX}/list_projects`, { token, body: {}, headers: direct })).status, 401);
assert.equal((await operator(`${API_PREFIX}/list_projects`, { body: {}, headers: { ...direct, authorization: `Bearer ${OPERATOR_TOKEN}` } })).status, 200);

// A page that stays open does not keep the service from stopping.
const { promise: begun, resolve: begin } = Promise.withResolvers<IncomingMessage>();
void editor('/media/stream', { token, onAnswer: begin }).catch(() => undefined);
await begun;
const asked = Date.now();
service.kill('SIGTERM');
assert.equal((await ended).status, 0);
assert(Date.now() - asked < 10_000, 'the shutdown took too long');
console.log('serve-web.verify: passed');
