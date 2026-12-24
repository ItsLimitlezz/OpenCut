// The acceptance test of the built-in agent, with the built CLI in real processes: `occ serve` with a
// file of provider keys, and a client that has only an address and a token file. Nobody has the project
// open. The service is killed while a run waits for an approval, and the approval after the restart
// still counts. Takes half a minute, because a killed service keeps its claim on a run for that long.
import { createTestProject, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_KEY, lastResults, startFakeProvider } from '../server/headless/agent-test-provider.ts';
import { uploadDir } from '../server/media-dir.ts';
import { getStoredEntry } from '../server/plugins/project-store.ts';

type Json = Record<string, any>;

const ROOT = join(import.meta.dirname, '..');
const OCC = join(TEST_ROOT, 'cli-dist', 'occ.mjs');
execFileSync(process.execPath, [join(ROOT, 'scripts/build-cli.mjs'), join(TEST_ROOT, 'cli-dist')]);
// What a full installation has beside cli-dist.
for (const folder of ['node_modules', 'public']) symlinkSync(join(ROOT, folder), join(TEST_ROOT, folder), 'junction');
// The start-up check wants models that a fresh checkout does not have. It has its own tests.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
writeFileSync(PRELOAD, `
  import { registerHooks } from 'node:module';
  registerHooks({ load: (url, context, next) => {
    const loaded = next(url, context);
    if (!url.endsWith('/occ-local.mjs')) return loaded;
    const parts = String(loaded.source).split('async function checkRuntime() {');
    if (parts.length !== 2) throw new Error('the start-up check is not where this test expects it');
    return { ...loaded, source: parts.join('async function checkRuntime() { return [];') };
  } });
`);

const provider = await startFakeProvider();
const KEYS = join(TEST_ROOT, 'provider-keys.env');
const prices = JSON.stringify({ 'openrouter/model-1': { input: 1, output: 10 } });
writeFileSync(KEYS, Object.entries({ ...provider.settings, AGENT_MODEL_PRICES: prices }).map(([name, value]) => `${name}='${value}'\n`).join(''), { mode: 0o600 });
const env = { ...process.env, OPENCHATCUT_PROVIDER_KEYS_FILE: KEYS };

const children = new Set<ChildProcess>();
process.prependListener('exit', () => children.forEach((child) => child.kill('SIGKILL')));
/** Everything that anybody could read. */
let said = '';

async function serve(): Promise<{ readonly service: ChildProcess; readonly origin: string }> {
  const service = spawn(process.execPath, ['--no-deprecation', '--import', PRELOAD, OCC, 'serve', '--port', '0', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(service);
  service.stderr.on('data', (chunk) => { said += chunk; });
  service.stdout.on('data', (chunk) => { said += chunk; });
  const [line] = await Promise.race([
    once(service.stdout, 'data'),
    once(service, 'exit').then(() => { throw new Error(`the service did not start: ${said}`); }),
  ]);
  return { service, origin: JSON.parse(String(line)).origin };
}

function occ(args: readonly string[], more: NodeJS.ProcessEnv = {}): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--no-deprecation', OCC, ...args], { env: { ...env, ...more }, timeout: 90_000 }, (error, stdout, stderr) => {
      said += stdout + stderr;
      resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
    });
  });
}

/** Text of every file below a folder. */
const contentsOf = (folder: string): string => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1')).join('\n');

mkdirSync(uploadDir(), { recursive: true });
const { id: projectId } = await createTestProject('Interview');
const itemsOf = async (): Promise<Json[]> => ((await getStoredEntry(`project:${projectId}`)).value as Json).timelines[0].items;

let { service, origin } = await serve();
/** Every token is shown only when its key is made. */
const tokens: string[] = [];
async function createKey(name: string, scopes: string): Promise<string> {
  const { status, stdout, stderr } = await occ(['key', 'create', name, '--scopes', scopes, '--json']);
  assert.equal(status, 0, stderr);
  said = said.replace(stdout, '');
  const { token } = JSON.parse(stdout);
  tokens.push(token);
  const file = join(TEST_ROOT, `${name}.token`);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return file;
}
// Who gives the task cannot approve what comes of it.
const laptop = await createKey('laptop', 'read,propose,agent');
const reviewer = await createKey('reviewer', 'read,review');

/** `occ remote` on another machine, which has no keys of a provider. */
async function remote(operation: string, args: Json, OCC_TOKEN_FILE = laptop): Promise<Json> {
  const { status, stdout, stderr } = await occ(
    ['remote', operation, '--args', JSON.stringify({ projectId, ...args }), '--json'],
    { OCC_URL: origin, OCC_TOKEN_FILE, OPENCHATCUT_PROVIDER_KEYS_FILE: undefined },
  );
  assert.equal(status, 0, `${operation}: ${stderr}`);
  return JSON.parse(stdout);
}

const [status, doctor, unset] = await Promise.all([
  occ(['status'], { OPENCHATCUT_PORT: new URL(origin).port }), occ(['doctor']), occ(['doctor'], { OPENCHATCUT_PROVIDER_KEYS_FILE: undefined }),
]);
assert.match(status.stdout, /^agent openrouter$/m);
assert.match(doctor.stdout, /^ok {4}agent$/m);
assert.match(unset.stdout, /^warn {2}agent — .*OPENCHATCUT_PROVIDER_KEYS_FILE/m);

// It looks, wants to move a title, and somebody has to agree.
const LOOK = { calls: [{ name: 'read_timeline', args: {} }] };
const move = (startFrame: number) => ({ name: 'apply_edit', args: { edits: [{ tool: 'move_item', args: { itemId: 'item-1', startFrame } }], summary: 'Move the title' } });
provider.script.push(LOOK, { calls: [move(90)] });
const runId = randomUUID();
const start = { requestId: runId, prompt: 'Move the second title to second three.', budget: { maxCostUsd: 5 } };
assert.equal((await remote('start_agent_run', start)).run.id, runId);
const before = (await remote('get_agent_run', { runId, waitSeconds: 55 })).run;
assert.equal(before.status, 'waiting', before.error);
assert.deepEqual([before.status, before.waitingFor[0].tool, before.usage.costUsd.toFixed(5)], ['waiting', 'apply_edit', '0.00020']);
assert.equal((await itemsOf())[1]!.startFrame, 30);

service.kill('SIGKILL');
await once(service, 'exit');
({ service, origin } = await serve());

// The same request is still the same run, and it still waits for the same approval.
assert.equal((await remote('start_agent_run', start)).run.id, runId);
const after = (await remote('get_agent_run', { runId, waitSeconds: 55 })).run;
assert.deepEqual([after.status, after.waitingFor], ['waiting', before.waitingFor]);
assert.equal((await itemsOf())[1]!.startFrame, 30);
assert.equal(provider.requests.length, 2, 'nothing was asked twice');
const [{ approvalId }] = after.waitingFor;
assert.deepEqual((await remote('list_approvals', { status: 'pending' }, reviewer)).approvals.map(({ id }: Json) => id), [approvalId]);

provider.script.push({ text: 'The title starts at second three.' });
await remote('approve_action', { approvalId }, reviewer);
let { run } = await remote('get_agent_run', { runId, waitSeconds: 55 });
assert.equal(run.status, 'completed', run.error);
assert.equal(run.answer, 'The title starts at second three.');
assert.deepEqual([run.usage.requests, run.usage.costUsd.toFixed(5), run.steps.length], [3, '0.00030', 2]);
assert.equal((await itemsOf())[1]!.startFrame, 90);
assert.match(lastResults(provider.requests[2]!), /applied/);

// A rejection changes nothing, and the model hears the reason. Out of budget the run pauses, and goes on with more.
provider.script.push(LOOK, { calls: [move(300)] }, { text: 'Then it stays.' });
const second = randomUUID();
await remote('start_agent_run', { requestId: second, prompt: 'Move it again.', budget: { maxRequests: 2 } });
({ run } = await remote('get_agent_run', { runId: second, waitSeconds: 55 }));
assert.equal(run.status, 'waiting', run.error);
await remote('reject_action', { approvalId: run.waitingFor[0].approvalId, reason: 'It is fine there.' }, reviewer);
({ run } = await remote('get_agent_run', { runId: second, waitSeconds: 55 }));
assert.deepEqual([run.status, /model requests/.test(run.error)], ['paused', true]);
await remote('continue_agent_run', { runId: second, requestId: randomUUID(), message: 'Go on.', budget: { maxRequests: 5 } });
({ run } = await remote('get_agent_run', { runId: second, waitSeconds: 55 }));
assert.deepEqual([run.status, run.answer], ['completed', 'Then it stays.']);
assert.match(JSON.stringify(provider.requests.at(-1)), /It is fine there/);
assert.equal((await itemsOf())[1]!.startFrame, 90);
assert.equal(provider.script.length, 0);

service.kill('SIGTERM');
assert.deepEqual(await once(service, 'exit'), [0, null]);
provider.close();
// No key is in anything that was printed, logged or stored.
const everything = said + contentsOf(join(TEST_ROOT, 'library'));
assert.match(everything, /Move the second title/);
for (const secret of [API_KEY, ...tokens]) assert(!everything.includes(secret), 'a secret was written down');
console.log('agent-service.verify: ok');
