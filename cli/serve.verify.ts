// `occ serve` as a running process: what its two listeners accept, how it treats an address or
// a library that is already taken, and what a crash and a shutdown leave behind.
import { createTestProject, MEDIA_ROOT, OPERATOR_TOKEN, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { API_PREFIX } from '../server/headless/contract.ts';
import { getJob } from '../server/headless/jobs.ts';
import { issueMachineKey } from '../server/headless/machine-keys.ts';

type Service = ChildProcessByStdio<null, Readable, Readable>;
interface Ready { readonly origin: string; readonly socket?: string; readonly pid: number }
interface Answer { readonly status: number; readonly body: Record<string, any> }

const RUN = join(TEST_ROOT, 'run');
mkdirSync(RUN);
const SOCKET = join(RUN, 'occ.sock');
// The start-up check wants models that a fresh checkout does not have. It has its own tests.
// A real bundle takes long, so a copy of RENDERER without the product assets stands for it.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
const RENDERER = join(TEST_ROOT, 'renderer');
const BUNDLED = join(TEST_ROOT, 'bundled');
const BUSY = join(TEST_ROOT, 'busy');
const STUCK = join(TEST_ROOT, 'stuck');
const BUNDLER = `
  import { cpSync, existsSync, rmSync, writeFileSync } from 'node:fs';
  export async function bundle({ outDir }) {
    writeFileSync(${JSON.stringify(BUNDLED)}, outDir);
    // Webpack lets nothing else run in its thread, and it can wait forever for its cache.
    for (const end = Date.now() + 20_000; existsSync(${JSON.stringify(BUSY)}) && Date.now() < end;);
    if (existsSync(${JSON.stringify(STUCK)})) {
      rmSync(${JSON.stringify(STUCK)});
      await new Promise(() => {});
    }
    cpSync(${JSON.stringify(RENDERER)}, outDir, { recursive: true });
    return outDir;
  }`;
writeFileSync(PRELOAD, `
  import { statSync, writeFileSync } from 'node:fs';
  import files from 'node:fs/promises';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  import { Server } from 'node:net';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : url.includes('/@remotion/bundler/') ? { format: 'module', shortCircuit: true, source: ${JSON.stringify(BUNDLER)} }
    : next(url, context) });
  files.cp = async () => {};
  syncBuiltinESMExports();
  process.env.TMPDIR = ${JSON.stringify(TEST_ROOT)}; // Not earlier: tsx would have to compile everything again.
  // The mode a socket is born with: whoever connects before a later chmod stays connected.
  const { listen } = Server.prototype;
  Server.prototype.listen = function (where, ...rest) {
    listen.call(this, where, ...rest);
    if (where.path && this.listening) writeFileSync(${JSON.stringify(join(TEST_ROOT, 'mode'))}, (statSync(where.path).mode & 0o777).toString(8));
    return this;
  };
  // Stands for what an interrupted render can leave open.
  process.once('SIGTERM', () => setInterval(() => {}, 1000));
`);
const bundle = () => readFileSync(BUNDLED, 'utf8');
// A page that never finishes loading instead of the renderer: the export is still running
// when the service stops, and nothing has to be bundled first.
mkdirSync(join(RENDERER, 'media'), { recursive: true });
writeFileSync(join(RENDERER, 'index.html'), '<!doctype html><script src="bundle.js"></script>');
writeFileSync(join(RENDERER, 'bundle.js'), 'for (;;);');
delete process.env.CC_REMOTION_BUNDLE;
process.umask(0); // The service has to restrict the socket itself.

const services = new Set<Service>();
process.on('exit', () => services.forEach((service) => service.kill('SIGKILL')));

function occ(args: readonly string[], env: Record<string, string> = { CC_REMOTION_BUNDLE: RENDERER }): Service {
  const service = spawn(
    process.execPath,
    ['--import', 'tsx', '--import', PRELOAD, join(import.meta.dirname, 'main.ts'), ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } },
  );
  services.add(service);
  service.once('exit', () => services.delete(service));
  return service;
}
const serve = (...args: string[]) => occ(['serve', '--port', '0', '--json', ...args]);

async function ready(service: Service): Promise<Ready> {
  let errors = '';
  service.stderr.on('data', (chunk) => { errors += chunk; });
  let output = '';
  for await (const chunk of service.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.endsWith('}\n')) return JSON.parse(output) as Ready;
  }
  throw new Error(`the service did not start: ${errors}`);
}

async function ended(service: Service): Promise<{ readonly status: number; readonly stderr: string }> {
  let stderr = '';
  service.stderr.on('data', (chunk) => { stderr += chunk; });
  const [status] = await once(service, 'close', { signal: AbortSignal.timeout(60_000) });
  return { status, stderr };
}

async function refused(...args: string[]): ReturnType<typeof ended> {
  const answer = await ended(serve(...args));
  assert.doesNotMatch(answer.stderr, /unexpected failure|\n\s+at /);
  return answer;
}

/** One request through the socket, or through TCP when `origin` is given. The body follows after `hold`. */
function call(
  path: string,
  { token = OPERATOR_TOKEN, body, headers = {}, origin, hold }: {
    token?: string; body?: object; headers?: Record<string, string>; origin?: string; hold?: Promise<unknown>;
  } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const target = origin ? { host: '127.0.0.1', port: new URL(origin).port } : { socketPath: SOCKET };
    const req = request({
      ...target,
      path,
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    }, async (res) => {
      try {
        resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(await res.toArray()).toString()) });
      } catch (error) {
        reject(error);
      }
    });
    req.once('error', reject);
    req.flushHeaders();
    void Promise.resolve(hold).then(() => req.end(body && JSON.stringify(body)));
  });
}

const operation = async (name: string, args: object) => {
  const { status, body } = await call(`${API_PREFIX}/${name}`, { body: args });
  assert.equal(status, 200, JSON.stringify(body));
  return body.result;
};

const project = await createTestProject('Served');
const { token: machineToken } = await issueMachineKey({ name: 'laptop', scopes: ['read'] });

const first = serve('--socket', SOCKET);
const { origin, ...details } = await ready(first);
assert.deepEqual(details, { socket: SOCKET, pid: first.pid });
assert.equal(readFileSync(join(TEST_ROOT, 'mode'), 'utf8'), '660');

// Both listeners are the same service with the same checks in front.
for (const via of [{}, { origin }]) {
  assert.deepEqual(await call('/healthz', via), { status: 200, body: { ok: true } });
  const { status, body } = await call(`${API_PREFIX}/operations`, { ...via, token: machineToken });
  assert.equal(status, 200);
  assert.equal(body.result.principal.name, 'laptop');
  assert.equal((await call(`${API_PREFIX}/operations`, { ...via, token: 'wrong' })).body.error.code, 'unauthenticated');
  for (const [name, value] of [['Host', 'example.org'], ['Origin', 'http://127.0.0.1']] as const) {
    assert.equal((await call(`${API_PREFIX}/operations`, { ...via, headers: { [name]: value } })).status, 403, name);
  }
  assert.equal((await call(API_PREFIX.slice(0, -1), via)).status, 404);
  // The operator endpoint knows only the operator's token.
  assert.equal((await call('/api/external-mcp/mcp', { ...via, token: machineToken })).status, 401);
  assert.equal((await call('/api/external-mcp/mcp', via)).status, 400);
}

// A taken address or library is refused, and what was there stays as it is, also the running export.
const { job: lost } = await operation('start_export', { projectId: project.id });
const file = join(TEST_ROOT, 'notes.txt');
writeFileSync(file, 'mine');
const [portInUse, inUse, notASocket, noFolder, libraryInUse] = await Promise.all([
  refused('--port', new URL(origin).port),
  refused('--socket', SOCKET),
  refused('--socket', file),
  refused('--socket', join(TEST_ROOT, 'missing', 'occ.sock')),
  refused(),
]);
assert.deepEqual([portInUse, inUse, notASocket, noFolder, libraryInUse].map(({ status }) => status), [1, 1, 1, 1, 1]);
assert.match(portInUse.stderr, /Cannot listen on port/);
assert.match(inUse.stderr, /in use/);
assert.match(notASocket.stderr, /not a socket/);
assert.match(noFolder.stderr, /folder must exist/);
assert.equal(JSON.parse(libraryInUse.stderr).error.message, 'Another CTD Edit Studio service already uses this library. Stop it first.');
assert.equal(readFileSync(file, 'utf8'), 'mine');
assert.equal((await call('/healthz')).status, 200);
assert.equal((await getJob(project.id, lost.id, 0, new AbortController().signal)).error, undefined);

// A key for one project may import from every media root, so none may contain the media of all.
const alias = join(TEST_ROOT, 'alias');
symlinkSync(MEDIA_ROOT, alias);
const elsewhere = join(MEDIA_ROOT, 'kept');
const render = (env: Record<string, string>) => (
  ended(occ(['render', project.id, '--out', join(TEST_ROOT, 'cut.mp4')], { CC_BROWSER_EXECUTABLE: '/bin/false', ...env })));
writeFileSync(STUCK, '');
const other = join(TEST_ROOT, 'other');
// On a new library, the service creates this folder only when it first stores something.
const records = join(other, 'headless', 'artifacts');
const [ownBundle, prebuilt, inRecords, ...exposed] = await Promise.all([
  // At the same time, only to save time: renders that find no browser delete their own bundle, but not a prebuilt one.
  // The first attempt at the own one never ends.
  render({}),
  render({ CC_REMOTION_BUNDLE: RENDERER }),
  ended(occ(['serve', '--port', '0', '--json', '--data-dir', other], { AGENT_IMPORT_ROOTS: records })),
  ...[MEDIA_ROOT, join(alias, 'new', 'library')].map(async (library) => ({
    folder: library, ...await refused('--data-dir', library),
  })),
  ended(occ(['serve', '--port', '0', '--json', '--data-dir', other], { MEDIA_DIR: elsewhere }))
    .then((answer) => ({ folder: elsewhere, ...answer })),
]);
for (const { stderr } of [ownBundle, prebuilt]) assert.match(stderr, /Failed to launch the browser/);
assert(!existsSync(STUCK) && !existsSync(bundle()));
assert(existsSync(join(RENDERER, 'index.html')));
assert.equal(inRecords.status, 2, inRecords.stderr);
assert.match(JSON.parse(inRecords.stderr).error.message, new RegExp(`root ${records} in .* is in ${join(other, 'headless')},`));
for (const { folder, status, stderr } of exposed) {
  assert.equal(status, 2, stderr);
  const { message } = JSON.parse(stderr).error;
  assert(message.includes(`root ${MEDIA_ROOT} in`) && message.includes(`contains ${folder},`), message);
}

// After a crash the next service takes over the socket and settles what was running.
first.kill('SIGKILL');
await once(first, 'exit');
assert(existsSync(SOCKET));
if (process.getuid?.() !== 0) { // Root may write everywhere.
  chmodSync(RUN, 0o555);
  const readOnly = await refused('--socket', SOCKET).finally(() => chmodSync(RUN, 0o755));
  assert.match(readOnly.stderr, /Cannot replace the leftover socket/);
}
// This one makes its own bundle, and it has a media root inside the library, which is fine.
const second = occ(['serve', '--port', '0', '--json', '--socket', SOCKET], {
  AGENT_IMPORT_ROOTS: join(process.env.OPENCHATCUT_DATA_DIR!, 'import'),
});
await ready(second);
const { job: resumed } = await operation('get_job', { projectId: project.id, jobId: lost.id });
assert.deepEqual([resumed.error, resumed.interruptions], [undefined, 1], 'the export goes on by itself');
assert.equal((await operation('cancel_job', { projectId: project.id, jobId: lost.id })).job.status, 'cancelled');

// A shutdown does not wait for a client that waits for a job, but still answers it, and
// also a request that is still being worked on.
const { job } = await operation('start_export', { projectId: project.id });
const waiting = operation('get_job', { projectId: project.id, jobId: job.id, waitSeconds: 55 });
const unfinished = call(`${API_PREFIX}/list_projects`, { body: {}, hold: waiting.then(() => delay(300)) });
await delay(1000); // Until the requests have arrived.
for (const end = Date.now() + 30_000; !existsSync(join(bundle(), 'media', 'uploads'));) {
  assert(Date.now() < end, 'the bundle was not finished');
  await delay(50);
}
assert.equal((await operation('get_job', { projectId: project.id, jobId: job.id })).job.status, 'running');
const asked = Date.now();
second.kill('SIGTERM');
const [answer, [code]] = await Promise.all([waiting, once(second, 'exit', { signal: AbortSignal.timeout(30_000) })]);
assert.deepEqual([answer.job.status, answer.job.error], ['queued', undefined], 'the next service goes on with it');
assert.equal((await unfinished).status, 200);
assert.equal(code, 0);
assert(Date.now() - asked < 10_000, 'the shutdown took too long');
assert(!existsSync(SOCKET));
assert(!existsSync(bundle()));

// Bundling keeps nobody waiting, also not the shutdown.
rmSync(BUNDLED);
writeFileSync(BUSY, '');
const third = occ(['serve', '--port', '0', '--json', '--socket', SOCKET], {});
await ready(third);
assert.equal((await operation('get_job', { projectId: project.id, jobId: job.id })).job.interruptions, 0);
for (const end = Date.now() + 30_000; !existsSync(BUNDLED);) {
  assert(Date.now() < end, 'the bundle was not started');
  await delay(50);
}
assert.equal((await call('/healthz')).status, 200);
assert(existsSync(bundle()) && !existsSync(join(bundle(), 'index.html')), 'the answer came after the bundle');
const stopped = Date.now();
third.kill('SIGTERM');
await once(third, 'exit', { signal: AbortSignal.timeout(30_000) });
assert(Date.now() - stopped < 5000, 'the shutdown waited for the bundle');
assert(!existsSync(bundle()));

console.log('serve: ok');
