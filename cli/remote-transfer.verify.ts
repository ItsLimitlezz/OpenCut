// Uploads, downloads and waiting for jobs against a small server that keeps real
// state and breaks connections on purpose. What must hold: nothing is sent twice
// that must not be, and a file is only called complete when every byte is right.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import type { JsonObject } from '../server/headless/contract.ts';
import { CliError } from './errors.ts';
import { createRemoteClient } from './remote-client.ts';
import { downloadArtifact, uploadFile, waitForJob } from './remote-transfer.ts';

const DIR = mkdtempSync(join(tmpdir(), 'occ-remote-transfer-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));
const PREFIX = '/api/headless/v1/';
const CHUNK = 1000;
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// --- The server ------------------------------------------------------------------

/** What happens to one request: before it is handled, or after it took effect. */
type Fault = 'none' | 'drop' | 'drop answer' | 'refuse' | ((req: IncomingMessage, res: ServerResponse) => void);
let faults: Fault[] = [];
let log: string[] = [];
let upload: { id: string; fileName: string; sizeBytes: number; receivedBytes: number; status: string };
let stored = Buffer.alloc(0);
let artifact = { id: 'a1', name: 'cut.mp4', sizeBytes: 0, sha256: '' };
let content = Buffer.alloc(0);
let jobs: JsonObject[] = [];
/** Runs before each request is handled. */
let onRequest: (what: string) => void = () => undefined;

class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`refused: ${code}`);
    this.status = status;
    this.code = code;
  }
}

function handle(name: string, args: JsonObject): JsonObject {
  if (name === 'create_upload') {
    stored = Buffer.alloc(0);
    upload = { id: 'u1', fileName: args.fileName as string, sizeBytes: args.sizeBytes as number, receivedBytes: 0, status: 'receiving' };
    return { upload, chunkBytes: CHUNK, uploadPath: 'unused' };
  }
  if (name === 'get_upload') return { upload };
  if (name === 'complete_upload') {
    if (sha256(stored) !== args.sha256) throw new Refusal(422, 'checksum_mismatch');
    upload = { ...upload, status: 'ready' };
    return { upload };
  }
  if (name === 'get_artifact') return { artifact };
  if (name === 'get_job') return { job: jobs.length > 1 ? jobs.shift() : jobs[0] };
  throw new Refusal(404, 'not_found');
}

function putChunk(offset: number, body: Buffer): JsonObject {
  if (offset !== stored.length) throw new Refusal(409, 'conflict');
  stored = Buffer.concat([stored, body]);
  upload = { ...upload, receivedBytes: stored.length };
  return upload;
}

/** Sends the headers of a download and returns the offset it starts at. */
function startDownload(req: IncomingMessage, res: ServerResponse): number {
  const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  const range = start > 0 ? { 'Content-Range': `bytes ${start}-${content.length - 1}/${content.length}` } : {};
  res.writeHead(start > 0 ? 206 : 200, { ...range, 'Content-Length': content.length - start });
  return start;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  const body = Buffer.concat(parts);
  const path = req.url!.slice(PREFIX.length);
  const offset = /^uploads\/p1\/u1\?offset=(\d+)$/.exec(path)?.[1];
  const what = req.method === 'PUT' ? `put ${offset}`
    : req.method === 'GET' ? `get ${req.headers.range ?? 'all'}` : path;
  log.push(what);
  onRequest(what);
  const fault = faults.shift();
  if (fault === 'drop') return req.socket.destroy();
  if (typeof fault === 'function') return fault(req, res);
  if (fault === 'refuse') return sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'Not with this key.' } });
  if (req.method === 'GET') {
    assert.equal(path, 'artifacts/p1/a1');
    return res.end(content.subarray(startDownload(req, res)));
  }
  try {
    const result = req.method === 'PUT' ? putChunk(Number(offset), body) : handle(path, JSON.parse(body.toString()) as JsonObject);
    if (fault === 'drop answer') return req.socket.destroy();
    return sendJson(res, 200, { ok: true, result });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return sendJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } });
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const client = createRemoteClient({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: 'token' });

/** Sends `count` bytes of the artifact from where the client asked, then breaks. */
const cutAfter = (count: number): Fault => (req, res) => {
  const start = startDownload(req, res);
  res.write(content.subarray(start, start + count));
  // Not before the client has stored them, because a reset can overtake the bytes.
  void savedPart(start + count).then(() => res.destroy());
};
const partOf = (target: string): string => `${target}.a1.part`;
/** Resolves once the part of `out` has this size. */
async function savedPart(size: number): Promise<void> {
  while (statSync(partOf(out)).size < size) await new Promise((done) => { realSetTimeout(done, 5); });
}

// --- Helpers -----------------------------------------------------------------------

const realSetTimeout = setTimeout;
// Pauses pass at once; the timers move by exactly what was announced.
mock.timers.enable({ apis: ['setTimeout'] });
/** What the pace of progress events is measured by. */
let clock = 0;
mock.method(performance, 'now', () => clock);
let events: JsonObject[] = [];
const onProgress = (event: JsonObject): void => {
  events.push(event);
  if (typeof event.retryInSeconds === 'number') {
    const pause = event.retryInSeconds * 1000;
    setImmediate(() => mock.timers.tick(pause));
  }
};
const pauses = (): unknown[] => events.flatMap(({ retryInSeconds }) => retryInSeconds ?? []);

function reset(...next: Fault[]): void {
  faults = next;
  log = [];
  events = [];
  onRequest = () => undefined;
}

async function failureOf(work: Promise<unknown>, exitCode: number, code: string): Promise<CliError> {
  const error = await work.then(() => assert.fail('expected a failure'), (reason: unknown) => reason);
  assert.ok(error instanceof CliError, String(error));
  assert.equal(error.exitCode, exitCode, error.message);
  assert.equal(error.report?.code, code, error.message);
  assert.equal(error.report?.message, error.message);
  return error;
}

// --- Upload ------------------------------------------------------------------------

const file = join(DIR, 'interview.mp4');
const bytes = randomBytes(3500);
writeFileSync(file, bytes);
const send = (more: { name?: string; resume?: string } = {}) => uploadFile(client, { projectId: 'p1', file, onProgress, ...more });
const ALL_CHUNKS = ['put 0', 'put 1000', 'put 2000', 'put 3000'];

reset();
onRequest = (what) => { if (what === 'put 1000') clock += 1000; };
assert.equal((await send()).status, 'ready');
assert.deepEqual(stored, bytes);
assert.equal(upload!.fileName, 'interview.mp4');
assert.deepEqual(log, ['create_upload', ...ALL_CHUNKS, 'complete_upload']);
assert.deepEqual(events, [
  { uploadId: 'u1', receivedBytes: 0, sizeBytes: 3500 },
  { uploadId: 'u1', receivedBytes: 2000, sizeBytes: 3500 },
  { uploadId: 'u1', receivedBytes: 3500, sizeBytes: 3500 },
], 'the first, the last, and at most one per second between them');

reset();
await send({ name: 'other.mp4' });
assert.equal(upload!.fileName, 'other.mp4');

// The chunk never arrived: ask, then send it again.
reset('none', 'drop');
await send();
assert.deepEqual(stored, bytes);
assert.deepEqual(log, ['create_upload', 'put 0', 'get_upload', ...ALL_CHUNKS, 'complete_upload']);
assert.deepEqual(pauses(), [1]);

// It arrived and only the answer got lost: ask, then go on behind it.
reset('none', 'drop answer');
await send();
assert.deepEqual(stored, bytes);
assert.deepEqual(log, ['create_upload', 'put 0', 'get_upload', 'put 1000', 'put 2000', 'put 3000', 'complete_upload']);

// The service was still storing it when get_upload answered.
reset('none', 'drop', (_req, res) => {
  sendJson(res, 200, { ok: true, result: { upload } });
  putChunk(0, bytes.subarray(0, CHUNK));
});
await send();
assert.deepEqual(stored, bytes);
assert.deepEqual(log.slice(0, 6), ['create_upload', 'put 0', 'get_upload', 'put 0', 'get_upload', 'put 1000']);

// A lost answer to complete_upload.
reset('none', 'none', 'none', 'none', 'none', 'drop answer');
assert.equal((await send()).status, 'ready');
assert.deepEqual(log.slice(-2), ['complete_upload', 'complete_upload']);

// Five more tries with a growing pause, then the reason. Progress starts the count again.
reset('none', 'drop', 'drop', 'drop', 'none', 'none', ...Array<Fault>(6).fill('drop'));
await failureOf(send(), 6, 'connection_lost');
assert.deepEqual(pauses(), [1, 2, 4, 1, 2, 4, 8, 16]);

// A stored chunk is never sent again, whatever the answer says about it.
reset('none', (_req, res) => {
  putChunk(0, bytes.subarray(0, CHUNK));
  sendJson(res, 200, { ok: true, result: { ...upload, receivedBytes: 0 } });
});
await send();
assert.deepEqual(log, ['create_upload', ...ALL_CHUNKS, 'complete_upload']);

// create_upload would leave a second upload behind, so it is never repeated.
reset('drop answer');
await failureOf(send(), 6, 'connection_lost');
assert.deepEqual(log, ['create_upload']);

// The service's own refusals are final.
reset('none', 'refuse');
await failureOf(send(), 4, 'forbidden');
assert.deepEqual(log, ['create_upload', 'put 0']);
// A chunk that arrives twice is refused the second time. It is there, so the next one follows.
reset();
onRequest = (what) => { if (what === 'put 1000') putChunk(1000, bytes.subarray(1000, 2000)); };
assert.equal((await send()).status, 'ready');
assert.deepEqual(stored, bytes);
assert.deepEqual(log, ['create_upload', 'put 0', 'put 1000', 'get_upload', 'put 2000', 'put 3000', 'complete_upload']);
// Bytes that somebody else sent to this upload do not pass the checksum.
reset();
onRequest = (what) => { if (what === 'put 1000') putChunk(1000, Buffer.alloc(5)); };
await failureOf(send(), 1, 'checksum_mismatch');

// Resume from what the server has, also when that is everything.
for (const received of [0, 2000, 2345, 3500]) {
  reset();
  handle('create_upload', { fileName: 'interview.mp4', sizeBytes: 3500 });
  if (received) putChunk(0, bytes.subarray(0, received));
  assert.equal((await send({ resume: 'u1' })).status, 'ready');
  assert.deepEqual(stored, bytes);
  assert.deepEqual(log, ['get_upload', ...(received < 3500 ? [`put ${received}`] : []), 'complete_upload']);
  assert.deepEqual(events[0], { uploadId: 'u1', receivedBytes: received, sizeBytes: 3500 });
}
// A chunk of the interrupted run arrives after this one has asked where to go on.
reset();
handle('create_upload', { fileName: 'interview.mp4', sizeBytes: 3500 });
onRequest = () => {
  if (log.length === 2) putChunk(0, bytes.subarray(0, CHUNK));
};
assert.equal((await send({ resume: 'u1' })).status, 'ready');
assert.deepEqual(stored, bytes);
assert.deepEqual(log, ['get_upload', 'put 0', 'get_upload', 'put 1000', 'complete_upload']);
// A conflict that has another reason ends it.
reset('none', (_req, res) => sendJson(res, 409, { ok: false, error: { code: 'conflict', message: 'No.' } }));
handle('create_upload', { fileName: 'interview.mp4', sizeBytes: 3500 });
await failureOf(send({ resume: 'u1' }), 3, 'conflict');
assert.deepEqual(log, ['get_upload', 'put 0', 'get_upload']);
for (const other of [{ fileName: 'interview.mp4', sizeBytes: 3501 }, { fileName: 'b.mp4', sizeBytes: 3500 }]) {
  reset();
  handle('create_upload', other);
  assert.match((await failureOf(send({ resume: 'u1' }), 2, 'invalid_request')).message, new RegExp(`${other.fileName} with ${other.sizeBytes} bytes`));
  assert.deepEqual(log, ['get_upload'], 'nothing may be sent into the wrong upload');
}
// The server holds other bytes under the same name and size.
reset();
handle('create_upload', { fileName: 'interview.mp4', sizeBytes: 3500 });
putChunk(0, Buffer.alloc(1000));
await failureOf(send({ resume: 'u1' }), 1, 'checksum_mismatch');

// A file that something still writes to.
for (const moment of ['put 1000', 'put 3000']) {
  reset();
  onRequest = (what) => { if (what === moment) appendFileSync(file, 'more'); };
  assert.match((await failureOf(send(), 1, 'file_changed')).message, /changed while/);
  assert.equal(log.at(-1), moment, 'neither another chunk nor complete_upload may follow');
  writeFileSync(file, bytes);
}

reset();
const empty = join(DIR, 'empty.mp4');
writeFileSync(empty, '');
for (const path of [DIR, empty]) await failureOf(uploadFile(client, { projectId: 'p1', file: path, onProgress }), 2, 'invalid_request');
const missing = await failureOf(uploadFile(client, { projectId: 'p1', file: join(DIR, 'missing.mp4'), onProgress }), 1, 'local_file');
assert.match(missing.message, /no such file/);
// Root may read everything, so there is nothing to test then.
if (process.getuid?.() !== 0) {
  const locked = join(DIR, 'locked.mp4');
  writeFileSync(locked, bytes, { mode: 0o000 });
  await failureOf(uploadFile(client, { projectId: 'p1', file: locked, onProgress }), 1, 'local_file');
}
assert.deepEqual(log, [], 'no upload may be left behind for a file that cannot be sent');

// --- Download ------------------------------------------------------------------------

function serve(size: number, name = 'cut.mp4'): void {
  content = randomBytes(size);
  artifact = { id: 'a1', name, sizeBytes: size, sha256: sha256(content) };
}
let folders = 0;
function folder(): string {
  const path = join(DIR, `out-${folders += 1}`);
  mkdirSync(path);
  return path;
}
const fetchTo = (out: string, force = false, from = client) => (
  downloadArtifact(from, { projectId: 'p1', artifactId: 'a1', out, force, onProgress })
);

serve(200_000);
let out = folder();
reset();
assert.deepEqual(await fetchTo(out), { artifactId: 'a1', path: join(out, 'cut.mp4'), sizeBytes: 200_000, sha256: artifact.sha256 });
assert.deepEqual(readFileSync(join(out, 'cut.mp4')), content);
assert.deepEqual(readdirSync(out), ['cut.mp4']);
assert.deepEqual(events, [
  { artifactId: 'a1', receivedBytes: 0, sizeBytes: 200_000 },
  { artifactId: 'a1', receivedBytes: 200_000, sizeBytes: 200_000 },
]);

// Interrupted twice: each time it goes on where it stopped.
out = join(folder(), 'mine.mp4');
reset('none', cutAfter(70_000), 'drop', cutAfter(50_000));
await fetchTo(out);
assert.deepEqual(readFileSync(out), content);
assert.deepEqual(log, ['get_artifact', 'get all', 'get bytes=70000-', 'get bytes=70000-', 'get bytes=120000-']);
assert.deepEqual(pauses(), [1]);

// Given up: the part stays, and the next run continues it.
out = join(folder(), 'cut.mp4');
reset('none', cutAfter(70_000), ...Array<Fault>(6).fill('drop'));
await failureOf(fetchTo(out), 6, 'connection_lost');
assert.deepEqual(pauses(), [1, 2, 4, 8, 16]);
assert.equal(existsSync(out), false);
assert.equal(readFileSync(partOf(out)).length, 70_000);
reset();
await fetchTo(out);
assert.deepEqual(log, ['get_artifact', 'get bytes=70000-']);
assert.deepEqual(readFileSync(out), content);

// A stalled connection counts as broken.
out = join(folder(), 'cut.mp4');
reset('none', (_req, res) => {
  res.writeHead(200, { 'Content-Length': content.length }).write(content.subarray(0, 500));
});
await fetchTo(out, false, {
  ...client,
  async getArtifact(...args) {
    const res = await client.getArtifact(...args);
    // The minute without news passes at once.
    res.setTimeout = (ms, callback) => {
      assert.equal(ms, 60_000);
      if (args[2] === 0) void savedPart(500).then(callback);
      return res;
    };
    return res;
  },
});
assert.deepEqual(log, ['get_artifact', 'get all', 'get bytes=500-']);
assert.deepEqual(readFileSync(out), content);

// A part of something else, shorter, as long as or longer than this artifact: start over.
for (const size of [1000, 200_000, 200_001]) {
  out = join(folder(), 'cut.mp4');
  writeFileSync(partOf(out), randomBytes(size));
  reset();
  await fetchTo(out);
  assert.equal(log.at(-1), 'get all');
  assert.deepEqual(readFileSync(out), content);
}
// Two runs of the same command share the part, also when it is one of something else.
for (const leftover of [0, 1000, 200_001]) {
  out = join(folder(), 'cut.mp4');
  if (leftover) writeFileSync(partOf(out), randomBytes(leftover));
  reset();
  // On a busy machine one could be done before the other looks whether the name is free.
  let answered = 0;
  const together: typeof client = {
    ...client,
    call: (...args) => client.call(...args).finally(() => { answered += 1; }),
    async getArtifact(...args) {
      while (answered < 2) await new Promise((done) => { realSetTimeout(done, 5); });
      return client.getArtifact(...args);
    },
  };
  const [one, other] = await Promise.all([fetchTo(out, false, together), fetchTo(out, false, together)]);
  assert.deepEqual(one, other);
  assert.deepEqual(readFileSync(out), content);
  assert.deepEqual(readdirSync(join(out, '..')), ['cut.mp4']);
}
// The whole other run happens while the first one downloads: the same file is not in the way, another one is.
for (const [other, taken] of [[content, false], [randomBytes(200_000), true]] as const) {
  out = join(folder(), 'cut.mp4');
  reset('none', (req, res) => {
    writeFileSync(out, other);
    res.end(content.subarray(startDownload(req, res)));
  });
  const run = fetchTo(out);
  if (taken) await assert.rejects(run, /already exists/);
  else assert.equal((await run).path, out);
  assert.deepEqual(readFileSync(out), other);
}
// The bytes of the second arrive when the first has given the file its name.
for (const force of [false, true]) {
  out = join(folder(), 'cut.mp4');
  let second: Promise<JsonObject> | undefined;
  reset('none', (req, res) => {
    second = fetchTo(out, force);
    faults = ['none', (lateReq, lateRes) => {
      res.end(content.subarray(startDownload(req, res)));
      void first.then(() => lateRes.end(content.subarray(startDownload(lateReq, lateRes))));
    }];
  });
  const first = fetchTo(out, force);
  assert.deepEqual(await first, await second);
  assert.deepEqual(log, ['get_artifact', 'get all', 'get_artifact', 'get all']);
  assert.deepEqual(readFileSync(out), content);
  assert.deepEqual(readdirSync(join(out, '..')), ['cut.mp4']);
}
// What another program or another artifact has under a similar name is not touched.
out = join(folder(), 'cut.mp4');
const strangers = [`${out}.part`, `${out}.b2.part`];
for (const stranger of strangers) writeFileSync(stranger, 'mine');
reset();
await fetchTo(out);
assert.deepEqual(strangers.map((stranger) => readFileSync(stranger, 'utf8')), ['mine', 'mine']);

// Wrong bytes never get the real name, and do not spoil the next try.
for (const wrong of [randomBytes(200_000), Buffer.concat([content, Buffer.from('x')])]) {
  out = join(folder(), 'cut.mp4');
  const right = content;
  content = wrong;
  reset();
  await failureOf(fetchTo(out), 1, 'checksum_mismatch');
  assert.deepEqual(log, ['get_artifact', 'get all']);
  assert.deepEqual(readdirSync(join(out, '..')), []);
  content = right;
}

// A body without end is cut off instead of filling the disk.
out = join(folder(), 'cut.mp4');
let written = 0;
reset('none', (_req, res) => {
  const pump = (): void => {
    while (written < 200 && res.write(content)) written += 1;
    written += 1;
    if (written >= 200) res.end();
  };
  res.on('drain', pump);
  pump();
});
await failureOf(fetchTo(out), 1, 'checksum_mismatch');
assert.ok(written < 200, 'the client must hang up');

// An existing file stays unless --force; anything else always stays.
out = join(folder(), 'cut.mp4');
writeFileSync(out, 'mine');
reset();
assert.match((await failureOf(fetchTo(out), 1, 'target_exists')).message, /--force/);
await failureOf(fetchTo(join(out, '..')), 1, 'target_exists');
assert.equal(readFileSync(out, 'utf8'), 'mine');
assert.deepEqual(log, ['get_artifact', 'get_artifact']);
await fetchTo(out, true);
assert.deepEqual(readFileSync(out), content);
const parent = folder();
mkdirSync(join(parent, 'cut.mp4'));
await failureOf(fetchTo(parent, true), 1, 'target_exists');
// Also one that appears during the download.
out = join(folder(), 'cut.mp4');
onRequest = (what) => { if (what === 'get all') writeFileSync(out, 'mine'); };
await failureOf(fetchTo(out), 1, 'target_exists');
assert.equal(readFileSync(out, 'utf8'), 'mine');

// The server's name cannot leave the folder.
for (const [name, saved] of [
  ['../../evil.mp4', 'evil.mp4'], ['/etc/evil.mp4', 'evil.mp4'], ['..\\evil.mp4', 'evil.mp4'], ['..', 'a1'], ['', 'a1'],
  ['.bashrc', 'bashrc'], ['a\u0000\n\u202eb:c.mp4', 'a___b_c.mp4'], ['Übung 1.mp4', 'Übung 1.mp4'],
] as const) {
  serve(10, name);
  out = folder();
  reset();
  assert.equal((await fetchTo(out)).path, join(out, saved));
  assert.deepEqual(readdirSync(out), [saved]);
}
reset();
assert.match((await failureOf(fetchTo(join(DIR, 'nowhere', 'cut.mp4')), 1, 'local_file')).message, /no such file/);

// --- Jobs ------------------------------------------------------------------------------

const follow = (from = client) => waitForJob(from, { projectId: 'p1', jobId: 'j1', onProgress });
const running = { id: 'j1', status: 'running', progress: 0.5, phase: 'render', processedFrames: 5, totalFrames: 10 };
const completed = { id: 'j1', status: 'completed', progress: 1, artifactId: 'a1' };
const QUEUED_EVENT = { jobId: 'j1', status: 'queued', progress: 0, phase: undefined, processedFrames: undefined, totalFrames: undefined };

reset();
jobs = [{ id: 'j1', status: 'queued', progress: 0 }, { id: 'j1', status: 'queued', progress: 0 }, running, completed];
assert.deepEqual(await follow(), completed);
assert.deepEqual(events, [
  QUEUED_EVENT,
  { jobId: 'j1', status: 'running', progress: 0.5, phase: 'render', processedFrames: 5, totalFrames: 10 },
], 'an answer without news is no event');

reset('drop', 'drop answer');
jobs = [running, running, completed];
assert.deepEqual(await follow(), completed);
assert.deepEqual(pauses(), [1, 2]);

// A gateway's error page while the service restarts is a lost connection too.
reset('none', (_req, res) => res.writeHead(502, { 'Content-Type': 'text/html' }).end('<h1>Bad gateway</h1>'));
jobs = [running, completed];
assert.deepEqual(await follow(), completed);
// At the very start it means a wrong address, and so does a closed port.
reset((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Hello</h1>'));
await failureOf(follow(), 6, 'invalid_response');
await failureOf(follow(createRemoteClient({ origin: 'http://127.0.0.1:1', token: 'token' })), 6, 'unreachable');
assert.deepEqual(pauses(), []);
// But not once the service was there: it is restarting.
reset('drop');
jobs = [completed];
let refused = 0;
assert.deepEqual(await follow({
  ...client,
  async call(...args) {
    if (log.length === 1 && (refused += 1) <= 2) return createRemoteClient({ origin: 'http://127.0.0.1:1', token: 'token' }).call(...args);
    return client.call(...args);
  },
}), completed);
assert.deepEqual(events.map((event: JsonObject) => event.code), ['connection_lost', 'unreachable', 'unreachable']);

reset();
const failed = { id: 'j1', status: 'failed', progress: 0.5, error: { code: 'export_failed', message: 'No memory left.', retryable: true } };
jobs = [running, failed];
const jobFailure = await failureOf(follow(), 5, 'export_failed');
assert.match(jobFailure.message, /j1 failed: No memory left\./);
assert.deepEqual(jobFailure.report?.details, { job: failed });
jobs = [{ id: 'j1', status: 'cancelled', progress: 0.5 }];
assert.match((await failureOf(follow(), 5, 'job_cancelled')).message, /cancelled/);
reset('refuse');
await failureOf(follow(), 4, 'forbidden');

mock.timers.reset();
server.close();
console.log('remote transfer verified');
