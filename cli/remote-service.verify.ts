// The acceptance test for remote clients, with real processes only: `occ serve` with its
// own library, keys from `occ key`, and a second machine that has nothing but an empty
// home, the service's address and a token file. What must hold: a remote client can make
// a cut from a file on the server, every transport answers the same, and no edit is ever
// lost to somebody who worked from an older revision.
import { MEDIA_ROOT, TEST_ROOT, writeWav } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, execFile, spawn, type SpawnOptions } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { API_PREFIX } from '../server/headless/contract.ts';
import { ffmpegBin, ffprobeBin } from '../server/media-binaries.ts';
import { getStoredEntry } from '../server/plugins/project-store.ts';
import { checkRuntime } from './commands/doctor.ts';

type Json = Record<string, any>;
type Child = ChildProcessByStdio<null, Readable, Readable>;
interface Finished { readonly status: number | null; readonly stdout: string; readonly stderr: string }
/** Runs one operation over some transport: its result, or `{ error: { code, message, details? } }`. */
type Call = (operation: string, args: Json) => Promise<Json>;

// Never the variants that block: the service closes an idle connection meanwhile, and the next request would still use it.
const execute = promisify(execFile);
const MAIN = join(import.meta.dirname, 'main.ts');
const TSX = import.meta.resolve('tsx');
const LAPTOP = join(TEST_ROOT, 'laptop');
const LAPTOP_HOME = join(LAPTOP, 'home');
mkdirSync(LAPTOP_HOME, { recursive: true });
const RENDERER = join(TEST_ROOT, 'renderer');
// The start-up check wants models that a fresh checkout does not have. It has its own tests.
// In its place the service, loaded by now, waits for permission to touch its library and port.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
writeFileSync(PRELOAD, `
  import { registerHooks } from 'node:module';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: \`
        import { once } from 'node:events';
        export const checkRuntime = async () => { process.send('loaded'); await once(process, 'message'); return []; };
        export const runDoctorCommand = 0;\` }
    : next(url, context) });
`);

const children = new Set<Child>();
let serviceLog = '';
// First, or a running service would write into the folder that test-library.ts removes on exit.
process.prependListener('exit', (code) => {
  if (code) console.error(`The service said:\n${serviceLog}`);
  children.forEach((child) => child.kill('SIGKILL'));
});
// A signal alone would skip the exit handlers and leave the library and the service behind.
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));
setTimeout(() => { throw new Error('something never answered'); }, 10 * 60_000).unref();

function startNode(args: readonly string[], options: SpawnOptions = {}): Child {
  const child = spawn(process.execPath, ['--import', TSX, ...args], { stdio: ['ignore', 'pipe', 'pipe'], ...options }) as Child;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

const start = (args: readonly string[], options?: SpawnOptions): Child => startNode([MAIN, ...args], options);

async function finish(child: Child): Promise<Finished> {
  let [stdout, stderr] = ['', ''];
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [status] = await once(child, 'close');
  return { status, stdout, stderr };
}

// --- The server ----------------------------------------------------------------

/** `occ` in a terminal on the server. */
async function local(...args: string[]): Promise<Json> {
  const { status, stdout, stderr } = await finish(start([...args, '--json']));
  assert.equal(status, 0, `occ ${args.join(' ')}: ${stderr}`);
  return JSON.parse(stdout);
}

/** Loading takes seconds, longer than starting. `whenLoaded` runs in between. */
async function serve(port = '0', whenLoaded = async () => {}): Promise<{ readonly service: Child; readonly origin: string }> {
  const service = startNode(['--import', PRELOAD, MAIN, 'serve', '--port', port, '--json'], {
    // A killed render leaves its temporary files behind.
    env: { ...process.env, CC_REMOTION_BUNDLE: RENDERER, TMPDIR: TEST_ROOT },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  service.once('message', () => void whenLoaded().then(() => service.send('start')));
  service.stderr.on('data', (chunk) => { serviceLog += chunk; });
  service.once('exit', (code, signal) => { serviceLog += `(ended: ${code ?? signal})\n`; });
  let output = '';
  for await (const chunk of service.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.endsWith('}\n')) return { service, origin: JSON.parse(output).origin };
  }
  throw new Error('the service did not start');
}

interface Key { readonly id: string; readonly token: string; readonly file: string }
async function createKey(name: string, scopes: string, ...more: string[]): Promise<Key> {
  const { key, token } = await local('key', 'create', name, '--scopes', scopes, ...more);
  const file = join(LAPTOP, `${name}.token`);
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return { id: key.id, token, file };
}

/** The project exactly as it is on disk. */
const stored = async (projectId: string) => JSON.stringify((await getStoredEntry(`project:${projectId}`)).value);

/** In its own process: webpack would block this one, and with it the MCP clients, for many seconds. */
async function buildRenderer(): Promise<void> {
  const [module, folder] = [import.meta.resolve('../remotion/serve-bundle.mjs'), RENDERER].map((value) => JSON.stringify(value));
  const { status, stderr } = await finish(startNode(['-e', `import(${module}).then((bundle) => bundle.prebuildServeBundle(${folder}))`]));
  assert.equal(status, 0, stderr);
}

const hasChromium = (await checkRuntime()).some(({ name, ok }) => name === 'chromium' && ok);
/** Takes longest, so it is built while the rest runs. */
const renderer = hasChromium && buildRenderer();
const [first, laptop, writer] = await Promise.all([
  serve(),
  createKey('laptop', 'all'),
  createKey('writer', 'read,propose'),
]);
const { origin } = first;

// --- The second machine ----------------------------------------------------------

function startRemote(key: Key, ...args: string[]): Child {
  const env = { PATH: process.env.PATH, HOME: LAPTOP_HOME, OCC_URL: origin, OCC_TOKEN_FILE: key.file };
  return start(['remote', ...args], { cwd: LAPTOP, env });
}

async function remote(key: Key, ...args: string[]): Promise<Json> {
  const { status, stdout, stderr } = await finish(startRemote(key, ...args));
  assert.equal(status, 0, `occ remote ${args.join(' ')}: ${stderr}`);
  return JSON.parse(stdout);
}

/** What `--json` reports about a failure, after checking the exit code that scripts rely on. */
function errorOf({ status, stdout, stderr }: Finished, exitCode: number): Json {
  assert.deepEqual([status, stdout], [exitCode, ''], stderr);
  return JSON.parse(stderr.trimEnd().split('\n').at(-1)!).error;
}

const refused = async (exitCode: number, key: Key, ...args: string[]): Promise<Json> => (
  errorOf(await finish(startRemote(key, ...args, '--json')), exitCode)
);

const overCli: Call = async (operation, args) => {
  const finished = await finish(startRemote(laptop, operation, '--args', JSON.stringify(args), '--json'));
  // The only failure asked for this way is a stale edit.
  return finished.status === 0 ? JSON.parse(finished.stdout) : { error: errorOf(finished, 3) };
};

const overHttp: Call = async (operation, args) => {
  const response = await fetch(`${origin}${API_PREFIX}/${operation}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${laptop.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const { ok, result, error } = await response.json() as Json;
  assert.deepEqual([ok, response.status], error ? [false, 409] : [true, 200]);
  return error ? { error } : result;
};

async function connectMcp(transport: Transport): Promise<{ readonly client: Client; readonly call: Call }> {
  const client = new Client({ name: 'laptop', version: '1' });
  await client.connect(transport);
  return {
    client,
    async call(name, args) {
      const { structuredContent, isError } = await client.callTool({ name, arguments: args });
      const answer = structuredContent as Json;
      assert.equal(isError === true, 'error' in answer);
      return answer;
    },
  };
}
const mcpUrl = `${origin}${API_PREFIX}/mcp`;
// Before the service gets busy: `occ mcp` gives up when its first answer takes over 1.5 seconds.
const [direct, bridge] = await Promise.all([
  connectMcp(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${laptop.token}` } },
  })),
  connectMcp(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TSX, MAIN, 'mcp', '--no-launch', '--url', mcpUrl],
    cwd: LAPTOP,
    env: { PATH: process.env.PATH!, HOME: join(LAPTOP, 'mcp-home'), OPENCHATCUT_MCP_TOKEN_FILE: laptop.file },
  })),
]);

// --- The first cut, made over every transport --------------------------------------

const SOURCE = join(MEDIA_ROOT, 'source.mp4');
// Red from frame 18 to 53, black before and after.
await execute(ffmpegBin(), [
  '-v', 'error', '-f', 'lavfi', '-i', "color=black:s=320x180:r=24,drawbox=c=red:t=fill:enable='between(n,18,53)'",
  '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', SOURCE,
]);

const place = (...adds: Json[]) => [{ tool: 'edit_item', args: { adds } }];
const editArgs = (expectedRevision: string, ...adds: Json[]) => ({ expectedRevision, edits: place(...adds) });
const title = (words: string) => ({ type: 'text', text: words, durationInFrames: 24 });
const titles = (timeline: Json): string[] => timeline.items.map((item: Json) => item.props?.text).sort();

/** Creates, imports, reads, edits and repeats the edit. Returns everything the service answered. */
async function firstCut(call: Call): Promise<Json[]> {
  const created = await call('create_project', { name: 'First cut', width: 320, height: 180, fps: 24 });
  const { projectId } = created;
  const imported = await call('import_assets', { projectId, expectedRevision: created.revision, paths: [SOURCE] });
  const before = await call('read_timeline', { projectId });
  assert.deepEqual([before.revision, before.items], [imported.revision, []]);
  const edit = {
    projectId,
    ...editArgs(before.revision, { type: 'video', assetId: imported.imported[0].id, sourceStartFrame: 18, sourceDurationInFrames: 36 }),
  };
  const applied = await call('apply_edit', edit);
  const after = await call('read_timeline', { projectId });
  assert.deepEqual([after.revision, after.items.length, after.timeline.durationInFrames], [applied.revision, 1, 36]);
  const cut = await stored(projectId);

  const stale = await call('apply_edit', edit);
  assert.equal(stale.error?.code, 'stale_revision');
  assert.deepEqual(stale.error.details, { expectedRevision: before.revision, currentRevision: after.revision });
  assert.equal(await stored(projectId), cut, 'the stale edit changed the project');
  assert.equal(JSON.stringify(await call('read_timeline', { projectId })), JSON.stringify(after));
  return [created, imported, before, applied, after, stale];
}

/** The same answers with ids and revisions numbered in the order they appear. */
function comparable(answers: readonly Json[]): Json[] {
  const seen: string[] = [];
  return JSON.parse(JSON.stringify(answers).replace(/v\d+-[0-9a-f]{8}\b|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (id) => {
    if (!seen.includes(id)) seen.push(id);
    return `#${seen.indexOf(id)}`;
  }));
}

async function everyTransport(): Promise<string> {
  const [cli, http, mcp, stdio] = await Promise.all([overCli, overHttp, direct.call, bridge.call].map(firstCut)) as [Json[], Json[], Json[], Json[]];
  await bridge.client.close();
  assert.deepEqual(comparable(http), comparable(cli));
  assert.deepEqual(comparable(mcp), comparable(cli));
  assert.deepEqual(comparable(stdio), comparable(cli));
  return cli[0]!.projectId;
}

// --- A key for one project: upload, propose, versions ------------------------------

async function oneProject(): Promise<void> {
  const [{ projectId, revision: empty }, other] = await Promise.all(['Story', 'Private'].map((name) => (
    remote(laptop, 'create_project', '--args', JSON.stringify({ name }))
  ))) as [Json, Json];
  const guest = await createKey('guest', 'all', '--project', projectId);
  const inProject = ['--project', projectId];

  // It sees and changes this project only, and cannot find out which others exist.
  const [listed, elsewhere, nowhere, creating] = await Promise.all([
    remote(guest, 'list_projects'),
    refused(4, guest, 'read_timeline', '--project', other.projectId),
    refused(4, guest, 'read_timeline', '--project', 'no-such-project'),
    refused(4, guest, 'create_project', '--args', '{"name":"Mine"}'),
  ]);
  assert.deepEqual(listed.projects.map(({ id }: Json) => id), [projectId]);
  assert.equal(elsewhere.code, 'forbidden');
  assert.deepEqual(elsewhere, nowhere);
  assert.equal(creating.code, 'forbidden');

  // More than one chunk, so that the file has to be put together again.
  const recording = join(LAPTOP, 'interview.wav');
  writeWav(recording, 550);
  const upload = await remote(guest, 'upload', recording, ...inProject);
  const imported = await remote(guest, 'import_upload', ...inProject, '--args', JSON.stringify({ uploadId: upload.id, expectedRevision: empty }));
  const { assets: [asset] } = await remote(guest, 'list_assets', ...inProject);
  assert.deepEqual([asset.id, asset.name, asset.kind, asset.sizeBytes], [imported.imported[0].id, 'interview.wav', 'audio', statSync(recording).size]);
  const cut = await remote(guest, 'apply_edit', ...inProject, '--args', JSON.stringify({
    expectedRevision: imported.revision,
    edits: [
      { tool: 'edit_track', args: { action: 'create', json: '{"trackType":"audio"}' } },
      ...place({ type: 'audio', assetId: asset.id, durationInFrames: 60 }),
    ],
  }));
  const [saved, original] = await Promise.all([
    remote(guest, 'save_version', ...inProject, '--args', JSON.stringify({ name: 'Interview only', expectedRevision: cut.revision })),
    remote(guest, 'read_timeline', ...inProject),
  ]);

  // Who may only propose does not change the project. What was previewed is what is approved.
  const edit = JSON.stringify({ ...editArgs(cut.revision, title('Proposed')), summary: 'Add a title' });
  assert.equal((await refused(4, writer, 'apply_edit', ...inProject, '--args', edit)).code, 'forbidden');
  const { proposal } = await remote(writer, 'propose_edit', ...inProject, '--args', edit);
  const decision = ['approve_proposal', ...inProject, '--args', JSON.stringify({ proposalId: proposal.id })];
  assert.equal((await refused(4, writer, ...decision)).code, 'forbidden');
  const { preview } = await remote(laptop, 'read_proposal', ...decision.slice(1));
  assert.deepEqual(await remote(guest, 'read_timeline', ...inProject), original);
  const approved = await remote(laptop, ...decision);
  assert.equal(approved.proposal.decidedBy.id, laptop.id);
  const { projectId: _id, name: _name, revision, ...timeline } = await remote(guest, 'read_timeline', ...inProject);
  assert.equal(revision, approved.revision);
  assert.deepEqual(timeline, preview);
  assert(titles(timeline).includes('Proposed'));

  const restored = await remote(guest, 'restore_version', ...inProject, '--args', JSON.stringify({ versionId: saved.version.id, expectedRevision: revision }));
  assert.equal(restored.previousRevision, revision);
  assert.deepEqual(await remote(guest, 'read_timeline', ...inProject), original);
}

// --- Several editors at once ---------------------------------------------------------

async function nothingIsLost(): Promise<void> {
  const { projectId, revision } = await remote(laptop, 'create_project', '--args', '{"name":"Shared"}');
  const inProject = ['--project', projectId];
  const add = (base: string, words: string) => startRemote(laptop, 'apply_edit', ...inProject, '--json', '--args', JSON.stringify(editArgs(base, title(words))));

  // Two clients edit the same revision. One wins; the other is told, and can redo its edit.
  const both = await Promise.all(['Ada', 'Ben'].map(async (words) => ({ words, ...await finish(add(revision, words)) })));
  const [winner, loser] = both.sort((left, right) => left.status! - right.status!) as [typeof both[0], typeof both[0]];
  assert.equal(winner.status, 0, winner.stderr);
  assert.equal(errorOf(loser, 3).code, 'stale_revision');
  const seen = await remote(laptop, 'read_timeline', ...inProject);
  assert.equal(seen.revision, JSON.parse(winner.stdout).revision);
  assert.deepEqual(titles(seen), [winner.words]);

  // Somebody at the server edits after the client has read and before it writes.
  await local('edit', projectId, '--apply', '--ops', JSON.stringify(place(title('Local'))));
  const cut = await stored(projectId);
  assert.equal(errorOf(await finish(add(seen.revision, loser.words)), 3).code, 'stale_revision');
  assert.equal(await stored(projectId), cut, 'the stale edit changed the project');
  const current = await remote(laptop, 'read_timeline', ...inProject);
  assert.deepEqual(titles(current), [winner.words, 'Local'].sort());
  assert.equal((await finish(add(current.revision, loser.words))).status, 0);
  assert.deepEqual(titles(await remote(laptop, 'read_timeline', ...inProject)), ['Ada', 'Ben', 'Local']);
}

const [cutProject] = await Promise.all([everyTransport(), oneProject(), nothingIsLost()]);

// --- Exports, and a service that dies during one ----------------------------------------

/** Frames, enough for the service to die while it renders them. */
const LONG = 600;

/** How many frames a video has. */
const framesOf = async (path: string): Promise<number> => Number.parseInt((await execute(ffprobeBin(), [
  '-v', 'error', '-select_streams', 'v', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', path,
])).stdout, 10);
/** The average colour of its first frame. */
const colourOf = async (path: string) => [...(await execute(ffmpegBin(), [
  '-v', 'error', '-i', path, '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
], { encoding: 'buffer' })).stdout] as [number, number, number];

/** Returns the service that runs afterwards. */
async function exports(): Promise<Child> {
  await renderer;
  const { projectId, revision } = await remote(laptop, 'create_project', '--args', '{"name":"Long"}');
  await remote(laptop, 'apply_edit', '--project', projectId, '--args', JSON.stringify(
    editArgs(revision, { ...title('Long'), durationInFrames: LONG }),
  ));
  let jobId: string;
  let waited: Promise<Finished>;
  // The next service is loaded before the first one dies: the client keeps trying for half a
  // minute, and loading can take longer than that on a busy machine.
  const { service } = await serve(new URL(origin).port, async () => {
    const { job } = await remote(laptop, 'start_export', '--project', projectId, '--args', '{"name":"Long"}');
    jobId = job.id;
    const waiting = startRemote(laptop, 'wait', job.id, '--project', projectId, '--json');
    waited = finish(waiting);
    for await (const [progress] of on(waiting.stderr, 'data', { close: ['end'] })) {
      if (/"processedFrames":[1-9]/.test(progress)) break;
    }
    // The export must not show this, also not after its restart.
    await overHttp('apply_edit', { projectId, ...editArgs(job.revision, { ...title('Longer'), durationInFrames: LONG * 2 }) });
    first.service.kill('SIGKILL');
    await once(first.service, 'exit');
  });
  // The client that was waiting finds the new service by itself, which goes on with the same job.
  const survived = await waited!;
  assert.equal(survived.status, 0, survived.stderr);
  const done = JSON.parse(survived.stdout);
  assert.deepEqual([done.id, done.status, done.attempt, done.interruptions], [jobId!, 'completed', 2, 1]);
  const { artifacts } = await remote(laptop, 'list_artifacts', '--project', projectId);
  assert.deepEqual(artifacts.map(({ id }: Json) => id), [done.artifactId]);
  const { path: long } = await remote(laptop, 'download', done.artifactId, '--project', projectId, '--out', LAPTOP);
  assert.equal(await framesOf(long), LONG);

  const inProject = ['--project', cutProject];
  const started = await remote(laptop, 'start_export', ...inProject, '--args', '{"name":"First cut"}');
  const { artifactId } = await remote(laptop, 'wait', started.job.id, ...inProject);
  const { path } = await remote(laptop, 'download', artifactId, ...inProject, '--out', LAPTOP);
  assert.equal(path, join(LAPTOP, 'First cut.mp4'));
  assert.equal(await framesOf(path), 36);
  // The same picture as a still, which the client saves as a file and an agent sees as an image.
  const look = ['render_frames', ...inProject, '--args', '{"frames":[0]}', '--out', LAPTOP];
  const { images: [still] } = await remote(laptop, ...look);
  assert.equal(still.path, join(LAPTOP, 'frame-000000.jpg'));
  assert.equal((await refused(1, laptop, ...look)).code, 'target_exists');
  const { content } = await direct.client.callTool({ name: 'render_frames', arguments: { projectId: cutProject, frames: [0] } }) as Json;
  assert.deepEqual(content.map(({ type }: Json) => type), ['text', 'image']);
  const seen = join(TEST_ROOT, 'seen.jpg');
  writeFileSync(seen, content[1].data, 'base64');
  // The source is black before the part that was cut out.
  for (const picture of [path, still.path, seen]) {
    const [red, green, blue] = await colourOf(picture);
    assert(red > 180 && green < 60 && blue < 60, `${picture} is not red: ${[red, green, blue]}`);
  }
  return service;
}

const service = hasChromium ? await exports() : first.service;

// --- The end of a key ----------------------------------------------------------------------

await local('key', 'revoke', laptop.id);
assert.equal((await refused(4, laptop, 'list_projects')).code, 'unauthenticated');
await assert.rejects(direct.call('list_projects', {}), /revoked/);
assert((await remote(writer, 'list_projects')).projects.length > 0);

service.kill('SIGTERM');
assert.deepEqual(await once(service, 'exit'), [0, null]);
assert.deepEqual(readdirSync(LAPTOP_HOME), [], 'occ remote set something up on the client machine');
assert.doesNotMatch(serviceLog, /\[headless\]|occ1\./, 'an operation failed unexpectedly, or a token was logged');
console.log(`remote-service: ok${hasChromium ? '' : ' (exports skipped: no Chromium)'}`);
