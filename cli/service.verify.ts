// `occ status` and `occ logs` beside a running `occ serve`: when it is alive and when ready, and
// what is left of it after it has crashed.
import { createTestProject, OPERATOR_TOKEN, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { uploadDir } from '../server/media-dir.ts';

const SOCKET = join(TEST_ROOT, 'occ.sock');
const FULL = join(TEST_ROOT, 'full');
const secret = randomBytes(24).toString('base64url');
// The start-up check wants models that a fresh checkout does not have. It has its own tests.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
writeFileSync(PRELOAD, `
  import { existsSync } from 'node:fs';
  import files from 'node:fs/promises';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context) });
  const { statfs } = files;
  files.statfs = async (path) => (existsSync(${JSON.stringify(FULL)}) ? { bavail: 1, bsize: 4096 } : statfs(path));
  syncBuiltinESMExports();
  process.once('SIGUSR2', () => { throw new Error('crash', { cause: new Error('with ' + process.env.OPENAI_API_KEY) }); });
`);
mkdirSync(uploadDir(), { recursive: true });
const project = await createTestProject('Served');

const children = new Set<ChildProcess>();
process.on('exit', () => children.forEach((child) => child.kill('SIGKILL')));
function occ(args: readonly string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', PRELOAD, join(import.meta.dirname, 'main.ts'), ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OPENAI_API_KEY: secret, ...env },
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
async function run(args: readonly string[], env?: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  const child = occ(args, env);
  const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  return { status, stdout, stderr };
}
/** Answers through the socket, which is there before the port is known. */
async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const req = request({ socketPath: SOCKET, path, headers });
  req.end();
  const [res] = await once(req, 'response');
  return { status: res.statusCode, body: JSON.parse(await text(res)) };
}

// While it takes over its library, here a record that takes long to read, it is alive but not ready.
const folder = join(TEST_ROOT, 'library', 'headless', 'jobs', project.id);
mkdirSync(folder, { recursive: true });
const slow = join(folder, `${randomUUID()}.json`);
execFileSync('mkfifo', [slow]);
const service = occ(['serve', '--port', '0', '--socket', SOCKET, '--json']);
const printed = text(service.stderr);
const ready = once(service.stdout, 'data');
for (const end = Date.now() + 60_000; !existsSync(SOCKET);) {
  assert(Date.now() < end, 'the service did not start');
  await delay(50);
}
assert.deepEqual(await get('/healthz'), { status: 200, body: { ok: true } });
const { status: early, body: { ok, checks: [starting] } } = await get('/readyz');
assert.deepEqual([early, ok, starting.name, starting.ok], [503, false, 'service', false]);
writeFileSync(slow, '{}');
const { origin } = JSON.parse(String((await ready)[0]));
const OPENCHATCUT_PORT = new URL(origin).port;

const passed = ['database', 'storage', 'disk'].map((name) => ({ name, ok: true }));
assert.deepEqual(await get('/readyz'), { status: 200, body: { ok: true, checks: passed } });
assert.equal((await get('/readyz', { Origin: 'http://127.0.0.1' })).status, 403);
assert.equal((await get('/readyz', { Host: 'example.org' })).status, 403);

const [shown, json, extra] = await Promise.all([
  run(['status'], { OPENCHATCUT_PORT }), run(['status', '--json'], { OPENCHATCUT_PORT }), run(['status', 'now']),
]);
assert.equal(shown.status, 0, shown.stderr);
assert.match(shown.stdout, /^OpenChatCut \d\S+, up 0h \dm: ready\nok {4}database\nok {4}storage\nok {4}disk\nfree {2}library \d+\.\d GiB, .*\njobs {2}0 running, 0 queued, at most 50\nwait {2}0 approvals, 0 questions\nagent off, because no model provider is set up\n$/);
assert.deepEqual(JSON.parse(json.stdout).checks, passed);
assert.equal(extra.status, 2);

const isRoot = process.getuid?.() === 0; // It may read everything.
if (!isRoot) {
  const unreadable = join(TEST_ROOT, 'library', 'headless', 'questions', project.id);
  mkdirSync(unreadable, { recursive: true });
  chmodSync(unreadable, 0);
  const { status, stdout } = await run(['status'], { OPENCHATCUT_PORT });
  assert.equal(status, 0);
  assert.match(stdout, /\nwait {2}unknown, because the library cannot be read: see occ logs\n/);
  chmodSync(unreadable, 0o700);
}

// Without room it is still alive, and it says what to do.
writeFileSync(FULL, '');
assert.equal((await get('/readyz')).status, 503);
assert.equal((await get('/healthz')).status, 200);
const full = await run(['status'], { OPENCHATCUT_PORT });
assert.equal(full.status, 1);
assert.match(full.stdout, /: not ready\n[^]*fail {2}disk — Less than 1 GiB/);
assert.equal(full.stderr, 'The service is not ready.\n');

// It crashes, with a secret in the cause of the error.
service.kill('SIGUSR2');
assert.deepEqual(await once(service, 'exit'), [1, null]);
assert.match(await printed, /the service crashed: Error: crash[^]*with \[redacted\]/);
const stored = readFileSync(join(TEST_ROOT, 'library', 'headless', 'logs', 'service.log'), 'utf8');
for (const output of [await printed, stored]) assert(!output.includes(secret) && !output.includes(OPERATOR_TOKEN));

// The log is there without it.
const [gone, all, errors, last, wrong, elsewhere] = await Promise.all([
  run(['status', '--json'], { OPENCHATCUT_PORT }),
  run(['logs']),
  run(['logs', '--level', 'error', '--json']),
  run(['logs', '--lines', '1']),
  run(['logs', '--level', 'loud']),
  run(['logs', '--data-dir', join(TEST_ROOT, 'other')]),
]);
assert.deepEqual([gone.status, JSON.parse(gone.stderr).error.code], [6, 'unreachable']);
assert.match(all.stdout, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}info {3}OpenChatCut \S+ started, process \d+\n/);
assert.deepEqual(JSON.parse(errors.stdout).entries.map(({ message }: { message: string }) => message.split(':', 1)[0]), [
  `[headless] ignoring unreadable jobs record ${slow.slice(-41, -5)}`,
  ...(isRoot ? [] : ['[headless] could not count what waits for somebody']),
  '[headless] not ready, because the check "disk" failed', '[headless] the service crashed',
]);
assert.match(last.stdout, /^\S+ \S+ {2}error {2}\[headless\] the service crashed/);
assert.equal(wrong.status, 2);
assert.deepEqual([elsewhere.status, elsewhere.stdout], [0, '']);
assert.match(elsewhere.stderr, /no such entries/);
console.log('occ status and logs: ok');
