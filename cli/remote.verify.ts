// `occ remote` as a person or a script uses it: the real command in a child process,
// with an empty home and only a URL and a token file, against a small fake service.
// What must hold: stdout carries the result and nothing else, and mistakes are caught
// before anything is sent.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer, text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { JsonObject } from '../server/headless/contract.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'occ-remote-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));
const HOME = join(DIR, 'home');
mkdirSync(HOME);
const TOKEN = 'occ1.verify.secret-token';
const TOKEN_FILE = join(DIR, 'machine.token');
writeFileSync(TOKEN_FILE, `${TOKEN}\n`);

// --- The service -------------------------------------------------------------

const operation = (name: string, scope: string, description: string) => ({ name, scope, description, mutates: false, inputSchema: { type: 'object' } });
const DISCOVERY = {
  principal: { id: 'k1', name: 'laptop', scopes: ['read', 'edit'], projectId: 'p1' },
  version: '9.8.7',
  operations: [
    operation('list_projects', 'read', 'List the projects. Newest first.'),
    operation('read_timeline', 'read', 'Read a timeline.'),
    operation('apply_edit', 'edit', 'Change a project.'),
  ],
};
const VIDEO = Buffer.from('0123456789');
const ARTIFACT = { id: 'a1', name: 'cut.mp4', sizeBytes: VIDEO.length, sha256: createHash('sha256').update(VIDEO).digest('hex') };
const CHUNK = 4;

let requests: { readonly path: string; readonly args?: JsonObject; readonly range?: string; readonly at: number }[] = [];
/** How long each answer, and each byte of an artifact, takes. */
let paceMs = 0;
let chunkBytes = CHUNK;
let received = Buffer.alloc(0);
let fileName = '';
/** Called instead of answering, for the next chunk. */
let onChunk: ((res: ServerResponse) => void) | undefined;
/** What get_job answers, one after the other. The last one stays. */
let jobs: JsonObject[] = [];
let lookupFails = false;
/** Called instead of answering get_upload. */
let onGetUpload: (() => void) | undefined;

function upload(): JsonObject {
  return { id: 'u1', fileName, sizeBytes: VIDEO.length, receivedBytes: received.length };
}

function run(name: string, args: JsonObject): JsonObject | [status: number, code: string] {
  switch (name) {
    case 'read_timeline':
      return args.projectId === 'gone' ? [404, 'not_found'] : { given: args };
    case 'apply_edit':
      return [409, 'stale_revision'];
    case 'approve_proposal':
      return [403, 'forbidden'];
    case 'create_upload':
      fileName = String(args.fileName);
      received = Buffer.alloc(0);
      return { upload: upload(), chunkBytes };
    case 'get_upload':
      return { upload: upload() };
    case 'complete_upload':
      return { upload: { ...upload(), status: 'ready' } };
    case 'get_artifact':
      return { artifact: ARTIFACT };
    case 'render_frames':
      return { given: args, images: [7, 1200].map((frame) => ({ frame, mediaType: 'image/jpeg', data: Buffer.from(`picture ${frame}`).toString('base64') })) };
    case 'get_job':
      return { job: jobs.length > 1 ? jobs.shift() : jobs[0] };
    default:
      return [404, 'not_found'];
  }
}

const server = createServer(async (req, res) => {
  const body = await buffer(req);
  const path = req.url!.replace('/api/headless/v1/', '');
  const args = req.method === 'POST' ? JSON.parse(body.toString()) as JsonObject : undefined;
  requests.push({ path, args, range: req.headers.range, at: performance.now() });
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  const send = async (status: number, answer: JsonObject): Promise<void> => {
    await sleep(paceMs);
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
  };
  if (req.method === 'PUT') {
    const intercept = onChunk;
    onChunk = undefined;
    if (intercept) return intercept(res);
    received = Buffer.concat([received, body]);
    return send(200, { ok: true, result: upload() });
  }
  if (path === 'get_upload' && onGetUpload) return onGetUpload();
  if (path === 'operations' && lookupFails) return res.destroy();
  if (path === 'mcp') return send(406, { jsonrpc: '2.0', error: { code: -32000, message: 'Not Acceptable' }, id: null });
  if (path === 'operations') return send(200, { ok: true, result: DISCOVERY });
  if (path === 'artifacts/p1/a1') {
    const from = Number(/\d+/.exec(req.headers.range ?? '0')![0]);
    if (from > 0) res.writeHead(206, { 'Content-Range': `bytes ${from}-${VIDEO.length - 1}/${VIDEO.length}` });
    for (const byte of VIDEO.subarray(from)) {
      await sleep(paceMs);
      res.write(Buffer.of(byte));
    }
    return res.end();
  }
  if (path === 'create_upload' && args?.projectId === 'silent') return;
  const result = run(path, args ?? {});
  return Array.isArray(result)
    ? send(result[0], { ok: false, error: { code: result[1], message: `The service says ${result[1]}.` } })
    : send(200, { ok: true, result });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const URL_FLAG = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// --- The command -------------------------------------------------------------

const ENV: NodeJS.ProcessEnv = { ...process.env, HOME, USERPROFILE: HOME, OCC_URL: URL_FLAG, OCC_TOKEN_FILE: TOKEN_FILE };
for (const name of ['OPENCHATCUT_DATA_DIR', 'OPENCHATCUT_DEV_PROFILE_ID', 'OPENCHATCUT_MCP_TOKEN', 'OPENCHATCUT_MCP_TOKEN_FILE']) delete ENV[name];

const OCC = ['--import', import.meta.resolve('tsx'), join(ROOT, 'cli', 'main.ts'), 'remote'];

function start(args: readonly string[], cwd = ROOT) {
  return spawn(process.execPath, [...OCC, ...args], { cwd, env: ENV });
}

async function finish(child: ReturnType<typeof start>) {
  const [stdout, stderr, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  assert.doesNotMatch(stdout + stderr, /secret-token/);
  return { status: status as number, stdout, stderr };
}

function occ(args: readonly string[], stdin = '') {
  const child = start(args);
  child.stdin.end(stdin);
  return finish(child);
}

async function resultOf(args: readonly string[], stdin?: string): Promise<JsonObject> {
  const { status, stdout, stderr } = await occ(args, stdin);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout) as JsonObject;
}

const jsonLines = (stderr: string): JsonObject[] => stderr.trim().split('\n').map((line) => JSON.parse(line) as JsonObject);

// --- Running an operation ----------------------------------------------------

const argsFile = join(DIR, 'args.json');
// Windows editors put a byte order mark in front.
writeFileSync(argsFile, '\uFEFF{"trackId":"from-file"}');
assert.deepEqual(await Promise.all([
  resultOf(['read_timeline', '--project', 'p1']),
  resultOf(['read_timeline', '--args', '{"projectId":"p1","limit":2}', '--project', 'p1']),
  resultOf(['read_timeline', '--args', `@${argsFile}`, '--project', 'p1']),
  resultOf(['read_timeline', '--args', '-'], '{"projectId":"p2"}'),
]), [
  { given: { projectId: 'p1' } },
  { given: { projectId: 'p1', limit: 2 } },
  { given: { trackId: 'from-file', projectId: 'p1' } },
  { given: { projectId: 'p2' } },
]);

// Wrong usage is exit code 2 and never reaches the service.
requests = [];
const misuse: readonly (readonly [RegExp, ...string[]])[] = [
  [/missing remote operation/],
  [/not valid JSON/, 'read_timeline', '--args', '{projectId}'],
  [/JSON object/, 'read_timeline', '--args', '["p1"]'],
  [/JSON object/, 'read_timeline', '--args', 'null'],
  [/Cannot read the arguments file/, 'read_timeline', '--args', '@/nowhere/args.json'],
  [/different projects/, 'read_timeline', '--args', '{"projectId":"p1"}', '--project', 'p2'],
  [/unknown flag --limit/, 'read_timeline', '--limit', '2'],
  [/unexpected argument "p1"/, 'read_timeline', 'p1'],
  [/Did you mean `occ remote upload`\?/, 'uplod', argsFile, '--project', 'p1'],
  [/Did you mean `occ remote download`\?/, 'dowload', 'a1', '--project', 'p1', '--out', 'x'],
  [/missing file to upload/, 'upload', '--project', 'p1'],
  [/missing --project/, 'upload', argsFile],
  [/missing --out/, 'download', 'a1', '--project', 'p1'],
  [/missing --out/, 'render_frames', '--project', 'p1'],
  [/folder that exists/, 'render_frames', '--project', 'p1', '--out', join(DIR, 'nowhere')],
  [/folder that exists/, 'render_frames', '--project', 'p1', '--out', argsFile],
  [/missing job id/, 'wait', '--project', 'p1'],
  [/--timeout expects/, 'wait', 'j1', '--project', 'p1', '--timeout', '0'],
  [/--timeout expects/, 'upload', argsFile, '--project', 'p1', '--timeout', '1.5'],
];
for (let index = 0; index < misuse.length; index += 4) {
  await Promise.all(misuse.slice(index, index + 4).map(async ([message, ...args]) => {
    const { status, stdout, stderr } = await occ(args);
    assert.deepEqual([status, stdout], [2, ''], args.join(' '));
    assert.match(stderr, message);
  }));
}
assert.deepEqual(requests, []);

// Refusals of the service keep their exit code; a change is sent once.
const [stale, denied, noProject, typo, part, nonsense] = await Promise.all([
  occ(['apply_edit', '--project', 'p1', '--json']),
  occ(['approve_proposal', '--project', 'p1']),
  occ(['read_timeline', '--project', 'gone']),
  occ(['aply_edit', '--json']),
  occ(['timeline']),
  occ(['zzzzzzzzzzzz']),
]);
assert.deepEqual([stale.status, stale.stdout], [3, '']);
assert.deepEqual(jsonLines(stale.stderr), [{ error: { code: 'stale_revision', message: 'The service says stale_revision.' } }]);
assert.equal(requests.filter(({ path }) => path === 'apply_edit').length, 1);
assert.equal(denied.status, 4);
assert.match(denied.stderr, /The service says forbidden/);
assert.equal(noProject.status, 1);
assert.match(noProject.stderr, /The service says not_found/);
assert.equal(typo.status, 2);
assert.deepEqual((jsonLines(typo.stderr)[0].error as JsonObject).details, { suggestions: ['apply_edit'] });
assert.equal(part.status, 2);
assert.match(part.stderr, /Did you mean read_timeline\?/);
assert.equal(nonsense.status, 2);
assert.match(nonsense.stderr, /no remote operation "zzzzzzzzzzzz"\. `occ remote ops`/);

// "mcp" is another path of the service and does not answer like an operation.
const notAnOperation = await occ(['mcp']);
assert.equal(notAnOperation.status, 2);
assert.match(notAnOperation.stderr, /no remote operation "mcp"/);

// Looking for similar names must not hide what the service said.
lookupFails = true;
const unexplained = await occ(['read_timeline', '--project', 'gone', '--json']);
lookupFails = false;
assert.equal(unexplained.status, 1);
assert.equal((jsonLines(unexplained.stderr)[0].error as JsonObject).code, 'not_found');

// Images become files, and stdout says which. One that is there already is not replaced without --force.
{
  const folder = join(DIR, 'frames');
  mkdirSync(folder);
  const command = ['render_frames', '--project', 'p1', '--out', folder, '--args', '{"frames":[7,1200]}'];
  const paths = ['frame-000007.jpg', 'frame-001200.jpg'].map((name) => join(folder, name));
  const answer = {
    given: { frames: [7, 1200], projectId: 'p1' },
    images: [{ frame: 7, mediaType: 'image/jpeg', path: paths[0] }, { frame: 1200, mediaType: 'image/jpeg', path: paths[1] }],
  };
  assert.deepEqual(await resultOf(command), answer);
  assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), ['picture 7', 'picture 1200']);
  rmSync(paths[0]!);
  writeFileSync(paths[1]!, 'mine');
  const taken = await occ([...command, '--json']);
  assert.equal(taken.status, 1);
  assert.equal((jsonLines(taken.stderr)[0].error as JsonObject).code, 'target_exists');
  assert.deepEqual(readdirSync(folder).map((name) => readFileSync(join(folder, name), 'utf8')), ['mine'], 'all of them or none');
  // The second image cannot be written, as on a full disk: what was there stays, and nothing half done.
  mkdirSync(`${paths[1]}.part`);
  const full = await occ([...command, '--force', '--json']);
  assert.equal(full.status, 1);
  assert.equal((jsonLines(full.stderr)[0].error as JsonObject).code, 'local_file');
  rmSync(`${paths[1]}.part`, { recursive: true });
  assert.deepEqual(readdirSync(folder).map((name) => readFileSync(join(folder, name), 'utf8')), ['mine']);
  assert.deepEqual(await resultOf([...command, '--force']), answer);
  assert.equal(readFileSync(paths[1]!, 'utf8'), 'picture 1200');
  assert.equal(readdirSync(folder).length, 2);
}

// --- ops, upload, download, wait -----------------------------------------------

const video = join(DIR, "someone's video.mp4");
writeFileSync(video, VIDEO);
const saved = join(DIR, 'saved.mp4');
jobs = [
  { id: 'j1', status: 'running', progress: 0.257, phase: 'rendering', processedFrames: 3, totalFrames: 12 },
  { id: 'j1', status: 'completed', progress: 1, artifactId: 'a1' },
];
onChunk = (res) => res.destroy();
const [list, allOperations, sent, downloaded, waited] = await Promise.all([
  occ(['ops']),
  resultOf(['ops', '--json']),
  occ(['upload', video, '--project', 'p1', '--name', 'talk.mp4']),
  occ(['download', 'a1', '--project', 'p1', '--out', saved, '--json']),
  occ(['wait', 'j1', '--project', 'p1']),
]);
assert.match(list.stdout, /9\.8\.7, key "laptop" \(read, edit\), only for project p1/);
assert.match(list.stdout, /^list_projects +read +List the projects\.$/m);
assert.deepEqual(allOperations, DISCOVERY);

assert.equal((JSON.parse(sent.stdout) as JsonObject).status, 'ready', sent.stderr);
assert.deepEqual(received, VIDEO);
assert.equal(fileName, 'talk.mp4');
assert.match(sent.stderr, /^Upload u1: 0% of 0\.0 MB\n/);
assert.match(sent.stderr, /Trying again in 1 s/);
assert.match(sent.stderr, /Upload u1: 100% of/);

assert.deepEqual(readFileSync(saved), VIDEO);
assert.equal((JSON.parse(downloaded.stdout) as JsonObject).path, saved);
assert.deepEqual(jsonLines(downloaded.stderr).at(-1), { artifactId: 'a1', receivedBytes: 10, sizeBytes: 10 });
assert.equal((JSON.parse(waited.stdout) as JsonObject).artifactId, 'a1');
assert.equal(waited.stderr, 'Job j1: running, 25%, rendering, 3 of 12 frames\n');

jobs = [{ id: 'j2', status: 'failed', progress: 0, error: { code: 'render_failed', message: 'No picture.' } }];
const [failedJob, taken, replaced] = await Promise.all([
  occ(['wait', 'j2', '--project', 'p1']),
  occ(['download', 'a1', '--project', 'p1', '--out', video]),
  occ(['download', 'a1', '--project', 'p1', '--out', argsFile, '--force']),
]);
assert.deepEqual([failedJob.status, failedJob.stdout], [5, '']);
assert.match(failedJob.stderr, /No picture/);
assert.equal(taken.status, 1);
assert.match(taken.stderr, /--force/);
assert.equal(replaced.status, 0, replaced.stderr);
assert.deepEqual(readFileSync(argsFile), VIDEO);

// --- Ctrl-C during an upload -----------------------------------------------------

/** The command that a message told the person to run, without its "occ remote". */
const printedCommand = (stderr: string): string | undefined => /^ {2}occ remote (.*)$/m.exec(stderr)?.[1];

function runPrinted(command: string | undefined, cwd = ROOT) {
  return finish(spawn('sh', ['-c', `"$0" "$@" ${command}`, process.execPath, ...OCC], { cwd, env: ENV }));
}

function interrupted(child: ReturnType<typeof start>) {
  // Never answered, so the command is still sending when the signal arrives.
  onChunk = () => child.kill('SIGINT');
  return finish(child);
}
const interruptedUpload = (...more: string[]) => interrupted(start(['upload', video, '--project', 'p1', '--url', URL_FLAG, ...more]));
const stopped = await interruptedUpload('--name', 'talk.mp4', '--data-dir', DIR, '--timeout', '60');
assert.deepEqual([stopped.status, stopped.stdout], [130, '']);
const command = printedCommand(stopped.stderr);
assert.equal(command, `upload '${video.replace("'", "'\\''")}' --project p1 --name talk.mp4 --url ${URL_FLAG} --data-dir ${DIR} --timeout 60 --resume u1`);
const stoppedJson = jsonLines((await interruptedUpload('--json')).stderr).at(-1)?.error as JsonObject;
assert.deepEqual([stoppedJson.code, stoppedJson.details], ['interrupted', { uploadId: 'u1' }]);

// A resumed upload can be stopped before the service says anything about it.
const again = start(['upload', video, '--project', 'p1', '--resume', 'u1']);
onGetUpload = () => again.kill('SIGINT');
const stoppedAgain = await finish(again);
onGetUpload = undefined;
assert.equal(stoppedAgain.status, 130);
assert.match(stoppedAgain.stderr, /occ remote upload .* --resume u1$/m);

// The printed command works as it is, and continues instead of starting again.
fileName = 'talk.mp4';
received = VIDEO.subarray(0, CHUNK);
requests = [];
const resumed = await runPrinted(command);
assert.equal(resumed.status, 0, resumed.stderr);
assert.deepEqual(received, VIDEO);
assert.deepEqual(requests.map(({ path }) => path), ['get_upload', 'uploads/p1/u1?offset=4', 'complete_upload']);

// Also for names that look like flags.
writeFileSync(join(DIR, '--take.mp4'), VIDEO);
const odd = await interrupted(start(['upload', '--project', 'p1', '--name=--a.mp4', '--', '--take.mp4'], DIR));
assert.equal(printedCommand(odd.stderr), 'upload --project p1 --name=--a.mp4 --resume u1 -- --take.mp4');
const oddResumed = await runPrinted(printedCommand(odd.stderr), DIR);
assert.equal(oddResumed.status, 0, oddResumed.stderr);
assert.deepEqual(received, VIDEO);

// --- --timeout --------------------------------------------------------------------

/** Runs a command that needs longer than its limit, and returns what it says at the end. */
async function outOfTime(firstRequest: string, args: readonly string[]): Promise<string> {
  const started = performance.now();
  const { status, stdout, stderr } = await occ([...args, '--timeout', '2']);
  const ended = performance.now();
  // Starting the command and reaching the service take time too, on a busy machine a lot.
  const answered = ended - requests.find(({ path }) => path === firstRequest)!.at;
  assert.deepEqual([status, stdout], [6, ''], stderr);
  assert.ok(ended - started > 2000 && answered < 3500, `${args[0]} ended ${answered} ms after its first request`);
  return stderr;
}

// Each answer is quick, but there are too many of them.
paceMs = 300;
chunkBytes = 1;
jobs = [{ id: 'j3', status: 'running', progress: 0.5 }];
const late = join(DIR, 'late.mp4');
const runSlowly = (out: string, ...more: string[]) => {
  requests = [];
  return Promise.all([
    outOfTime('create_upload', ['upload', video, '--project', 'p1', ...more]),
    outOfTime('get_artifact', ['download', 'a1', '--project', 'p1', '--out', out, ...more]),
    outOfTime('get_job', ['wait', 'j3', '--project', 'p1', ...more]),
  ]);
};
const reports = (await runSlowly(join(DIR, 'late-json.mp4'), '--json')).map((stderr) => jsonLines(stderr).at(-1)?.error as JsonObject);
assert.deepEqual(reports.map(({ code, details }) => [code, details]), [['timeout', { uploadId: 'u1' }], ['timeout', undefined], ['timeout', undefined]]);
assert.match(String(reports[0].message), /--resume u1$/);

const [lateUpload, lateDownload, lateWait] = await runSlowly(late);
const uploadAgain = printedCommand(lateUpload);
const waitAgain = printedCommand(lateWait);
assert.match(lateUpload, /\nStopped by --timeout after 2 s\. The service keeps what it has\. Continue with:\n.*\n$/);
assert.equal(uploadAgain, `upload '${video.replace("'", "'\\''")}' --project p1 --timeout 2 --resume u1`);
assert.match(lateDownload, /\nStopped by --timeout after 2 s\. Run the same command again to continue the download\.\n$/);
assert.match(lateWait, /\nStopped by --timeout after 2 s\. The job is not stopped\. Wait again with:\n.*\n$/);
assert.equal(waitAgain, 'wait j3 --project p1 --timeout 2');

// Each continues where it was, and ends normally.
const [sentBytes, savedBytes] = [received.length, readFileSync(`${late}.a1.part`).length];
assert.ok(sentBytes > 0 && sentBytes < VIDEO.length && savedBytes > 0 && savedBytes < VIDEO.length, `${sentBytes}, ${savedBytes}`);
paceMs = 0;
jobs = [{ id: 'j3', status: 'completed', progress: 1 }];
requests = [];
const [unsent, ...continued] = await Promise.all([
  outOfTime('create_upload', ['upload', video, '--project', 'silent']),
  runPrinted(uploadAgain),
  occ(['download', 'a1', '--project', 'p1', '--out', late, '--timeout', '60']),
  runPrinted(waitAgain),
]);
assert.equal(unsent, 'Stopped by --timeout after 2 s. Nothing of the file was sent.\n');
for (const { status, stderr } of continued) assert.equal(status, 0, stderr);
assert.deepEqual(received, VIDEO);
assert.deepEqual(readFileSync(late), VIDEO);
assert.ok(requests.some(({ path }) => path === `uploads/p1/u1?offset=${sentBytes}`));
assert.ok(requests.some(({ range }) => range === `bytes=${savedBytes}-`));

// Nothing of the editor was set up on the client machine.
assert.deepEqual(readdirSync(HOME), []);
server.close();
server.closeAllConnections();
console.log('remote.verify: all checks passed');
