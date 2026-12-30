import { createTestProject, OPERATOR_TOKEN, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Agent, createServer, request, type ClientRequest, type IncomingHttpHeaders } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { text } from 'node:stream/consumers';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { claimOfflineProjectOwnership } from '../external-agent/project-edit-ownership.ts';
import { uploadDir } from '../media-dir.ts';
import { EXPORT_MEDIA } from '../plugins/export-plan.ts';
import { withAtomicProjectStore } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { artifactStore, storeArtifact } from './artifacts.ts';
import { API_PREFIX, defineOperation, SCOPES, UPLOAD_CHUNK_BYTES, type Operation, type Scope } from './contract.ts';
import { createHeadlessApi } from './http.ts';
import { issueMachineKey, revokeMachineKey } from './machine-keys.ts';
import { recordStore, type StoredRecord } from './records.ts';
import { OPERATIONS } from './registry.ts';
import { claimLibrary } from './service-lock.ts';
import { readServiceLog } from './service-log.ts';
import { uploads } from './uploads.ts';

const MIB = 1024 * 1024;
const fake = (name: string, run: Operation['run'], scope: Scope = 'read') => defineOperation({
  name,
  description: `Description of ${name}`,
  scope,
  access: 'open',
  mutates: false,
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Any text.' } }, additionalProperties: false },
  run,
});
let ran = 0;
let lastSignal: AbortSignal | undefined;
let waiting = Promise.withResolvers<AbortSignal>();
const api = createHeadlessApi([
  ...OPERATIONS,
  fake('read_echo', async ({ text }, { signal }) => {
    ran += 1;
    lastSignal = signal;
    return { text };
  }),
  fake('read_wait', (_args, { signal }) => {
    waiting.resolve(signal);
    return new Promise((resolve) => { signal.addEventListener('abort', () => resolve({}), { once: true }); });
  }),
  fake('read_unprintable', async () => ({ size: 1n })),
  fake('edit_nothing', async () => ({}), 'edit'),
  fake('edit_slowly', async () => {
    await sleep(200);
    return { ranMeanwhile: ran };
  }, 'edit'),
]);

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.map(String).join(' ')); };

// Every handled request is kept: at the end, none of them may have rejected or be left hanging.
const handled: Array<Promise<void>> = [];
const server = createServer((req, res) => { handled.push(api.handle(req, res)); });
await once(server.listen(0, '127.0.0.1'), 'listening');
const { port } = server.address() as AddressInfo;
server.keepAliveTimeout = 60_000; // Longer than this test, so that nothing but the service ends a connection.

const project = await createTestProject('HTTP');
const other = await createTestProject('Other');
const full = await issueMachineKey({ name: 'full', scopes: SCOPES });
const limited = await issueMachineKey({ name: 'limited', scopes: ['read'], projectId: project.id });
const uploader = await issueMachineKey({ name: 'uploader', scopes: ['upload'] });
const revoked = await issueMachineKey({ name: 'revoked', scopes: SCOPES });
await revokeMachineKey(revoked.key.id);

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly bytes: Buffer;
  readonly json: any;
}
interface Options {
  readonly token?: string | null;
  readonly headers?: Record<string, string>;
  /** The whole body, or a function that writes it. */
  readonly body?: string | Buffer | ((req: ClientRequest) => Promise<void>);
  readonly agent?: Agent;
}

function open(method: string, path: string, { token = full.token, headers = {}, agent }: Options = {}): ClientRequest {
  return request({
    host: '127.0.0.1',
    port,
    method,
    path: `${API_PREFIX}/${path}`, // Sent as it is, unlike with fetch().
    agent: agent ?? false,
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), ...headers },
  });
}

async function send(method: string, path: string, options: Options = {}): Promise<Answer> {
  const req = open(method, path, options);
  const response = once(req, 'response');
  if (typeof options.body === 'function') await options.body(req);
  else req.end(options.body);
  const [res] = await response;
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  const isJson = res.headers['content-type'] === 'application/json' && bytes.length > 0;
  return { status: res.statusCode, headers: res.headers, bytes, json: isJson ? JSON.parse(bytes.toString()) : undefined };
}

const JSON_TYPE = { 'Content-Type': 'application/json' };
const BYTES_TYPE = { 'Content-Type': 'application/octet-stream' };
const post = (operation: string, args: object = {}, token?: string) => (
  send('POST', operation, { token, headers: JSON_TYPE, body: JSON.stringify(args) })
);
async function result(operation: string, args: object): Promise<any> {
  const answer = await post(operation, args);
  assert.equal(answer.status, 200, JSON.stringify(answer.json));
  assert.equal(answer.json.ok, true);
  return answer.json.result;
}

function assertFailure(answer: Answer, status: number, code: string): void {
  assert.equal(answer.status, status, JSON.stringify(answer.json));
  assert.equal(answer.json.ok, false);
  assert.equal(answer.json.error.code, code);
  assert(answer.json.error.message.length > 10);
  assert.equal(answer.headers['cache-control'], 'no-store');
}

// A key comes first: without one, not even the shape of the API shows.
for (const token of [null, 'nonsense', revoked.token, `${full.token}x`]) {
  for (const [method, path] of [['GET', 'operations'], ['POST', 'read_echo'], ['POST', 'mcp'], ['GET', 'no/such/path'], ['DELETE', 'operations']] as const) {
    const answer = await send(method, path, { token });
    assertFailure(answer, 401, 'unauthenticated');
    assert.equal(answer.headers['www-authenticate'], 'Bearer');
  }
}
assert.equal((await send('GET', 'operations', { token: null, headers: { Authorization: `Basic ${full.token}` } })).status, 401);

// Discovery shows who is asking and only what that key may use.
const discovery = await send('GET', 'operations', { token: limited.token });
assert.equal(discovery.status, 200);
assert.equal(discovery.headers['cache-control'], 'no-store');
const { principal, version, operations } = discovery.json.result;
assert.deepEqual(principal, { id: limited.key.id, name: 'limited', scopes: ['read'], projectId: project.id });
assert.equal(version, JSON.parse(await readFile('package.json', 'utf8')).version);
assert.deepEqual(operations.find((entry: { name: string }) => entry.name === 'read_echo'), {
  name: 'read_echo',
  description: 'Description of read_echo',
  scope: 'read',
  mutates: false,
  inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'Any text.' } }, additionalProperties: false },
});
assert(operations.every((entry: { scope: string }) => entry.scope === 'read'));
assert((await send('GET', 'operations', { token: OPERATOR_TOKEN })).json.result.operations.length > operations.length);

// Operations.
assert.deepEqual((await post('read_echo', { text: 'hé' })).json, { ok: true, result: { text: 'hé' } });
await Promise.all(handled);
assert.equal(lastSignal?.aborted, false, 'a normal end is not a disconnect');
assertFailure(await post('read_echo', { wrong: 1 }), 400, 'invalid_request');
assertFailure(await post('edit_nothing', {}, limited.token), 403, 'forbidden');
assertFailure(await post('list_artifacts', { projectId: other.id }, limited.token), 403, 'forbidden');
assertFailure(await send('POST', 'read_echo', { headers: JSON_TYPE, body: '{"text":' }), 400, 'invalid_request');
assertFailure(await send('POST', 'read_echo', { headers: JSON_TYPE }), 400, 'invalid_request');
assertFailure(await send('POST', 'read_echo', { headers: JSON_TYPE, body: Buffer.from('{"text":"hé"}', 'latin1') }), 400, 'invalid_request');
assertFailure(await send('POST', 'read_echo', { body: '{}' }), 415, 'unsupported_media_type');
assertFailure(await send('POST', 'read_echo', { headers: { 'Content-Type': 'text/plain' }, body: '{}' }), 415, 'unsupported_media_type');
assert.equal((await send('POST', 'read_echo', { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' }, body: '{}' })).status, 200);
const slow = await send('POST', 'read_echo', {
  headers: JSON_TYPE,
  body: async (req) => {
    // One byte at a time, which also splits the two bytes of the é.
    for (const byte of Buffer.from('{"text":"hé"}')) {
      req.write(Buffer.of(byte));
      await tick();
    }
    req.end();
  },
});
assert.deepEqual(slow.json, { ok: true, result: { text: 'hé' } });

// An answer that cannot be written is a failure like any other, and does not stop the service.
assertFailure(await post('read_unprintable'), 500, 'internal');
assert.match(logged.splice(0).join('\n'), /BigInt/);

// Routes.
const upload = (await result('create_upload', { projectId: project.id, fileName: 'voice.wav', sizeBytes: 10 })).upload;
const uploadPath = `uploads/${project.id}/${upload.id}`;
for (const path of [
  '', 'nothing', 'READ_ECHO', 'read_echo/', '/read_echo', './read_echo', 'x/../read_echo', '%72ead_echo', 'operations/', 'mcp/',
  'uploads', `uploads/${project.id}`, `${uploadPath}/`, `uploads//${upload.id}`, `uploads/${project.id}//${upload.id}`,
  `uploads/%2e%2e/${upload.id}`, `uploads/../${upload.id}`, `uploads/${project.id}/%2e%2e`, `uploads/${project.id}/${upload.id}%00`,
  `uploads/${project.id}/${upload.id.toUpperCase()}`, `artifacts/${project.id}/..%2f..%2fetc%2fpasswd`, `artifacts/${project.id}/${upload.id}.json`,
]) {
  assertFailure(await send('GET', path), 404, 'not_found');
  for (const method of ['POST', 'PUT']) assertFailure(await send(method, path, { headers: JSON_TYPE, body: '{}' }), 404, 'not_found');
}
for (const [method, path, allow] of [
  ['POST', 'operations', 'GET'], ['GET', 'read_echo', 'POST'], ['DELETE', 'read_echo', 'POST'], ['GET', 'mcp', 'POST'],
  ['GET', uploadPath, 'PUT'], ['POST', `artifacts/${project.id}/${upload.id}`, 'GET, HEAD'],
] as const) {
  const answer = await send(method, path);
  assertFailure(answer, 405, 'method_not_allowed');
  assert.equal(answer.headers.allow, allow);
}

// Upload bytes.
const put = (query: string, body: Options['body'], options: Options = {}) => (
  send('PUT', `${uploadPath}${query}`, { headers: BYTES_TYPE, body, ...options })
);
for (const query of [
  '', '?', '?offset', '?offset=', '?offset=-1', '?offset=+0', '?offset=00', '?offset=0.0', '?offset=1e0', '?offset=0x0', '?offset=%30',
  '?offset=0&offset=0', '?offset=0&', '?offset=0&more=1', '?offset=0?offset=0', '?Offset=0', '?offset=99999999999999999999', '?offset=NaN',
]) assertFailure(await put(query, '01234'), 400, 'invalid_request');
assertFailure(await put('?offset=0', '01234', { headers: JSON_TYPE }), 415, 'unsupported_media_type');
assertFailure(await put('?offset=0', '01234', { token: limited.token }), 403, 'forbidden');
assertFailure(await put('?offset=5', '01234'), 409, 'conflict');
assertFailure(await send('PUT', `uploads/${other.id}/${upload.id}?offset=0`, { headers: BYTES_TYPE, body: '01234' }), 404, 'not_found');
assertFailure(await send('PUT', `uploads/no-such-project/${upload.id}?offset=0`, { headers: BYTES_TYPE, body: '01234' }), 404, 'not_found');
const received = async () => (await result('get_upload', { projectId: project.id, uploadId: upload.id })).upload.receivedBytes;
assert.equal(await received(), 0);

const hangUp = async (req: ClientRequest, sent: string) => {
  req.on('error', () => undefined);
  req.write(sent);
  const count = handled.length;
  while (handled.length === count) await tick();
  req.destroy();
  await handled.at(-1);
};
await hangUp(open('PUT', `${uploadPath}?offset=0`, { headers: { ...BYTES_TYPE, 'Content-Length': '10' } }), '01234');
assert.equal(await received(), 0, 'half a chunk does not count');
const ranBefore = ran;
await hangUp(open('POST', 'read_echo', { headers: { ...JSON_TYPE, 'Content-Length': '20' } }), '{}');
assert.equal(ran, ranBefore, 'half a request does not run');

// A key that is revoked while the body is on its way does not run anything any more.
for (const [path, body] of [['read_echo', '{}'], ['mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_echo"}}']] as const) {
  const { key, token } = await issueMachineKey({ name: 'late', scopes: SCOPES });
  assertFailure(await send('POST', path, {
    token,
    headers: { ...JSON_TYPE, Accept: 'application/json, text/event-stream' },
    body: async (req) => {
      req.write(body.slice(0, 1));
      await sleep(200); // By now the request was let in.
      await revokeMachineKey(key.id);
      req.end(body.slice(1));
    },
  }), 401, 'unauthenticated');
}
assert.equal(ran, ranBefore);

const chunk = await put('?offset=0', '01234', { token: uploader.token });
assert.equal(chunk.status, 200);
assert.equal(chunk.json.result.upload.id, upload.id);
assert.equal(chunk.json.result.upload.receivedBytes, 5);
assert.equal((await put('?offset=5', async (req) => {
  for (const part of ['5', '6', '789']) {
    req.write(part);
    await tick();
  }
  req.end();
})).json.result.upload.receivedBytes, 10);
assert.equal(await readFile(join(uploads.directory(project.id), upload.id, 'voice.wav'), 'utf8'), '0123456789');

// Early refusals reach a client that sends everything before it reads, as many simple ones do.
async function sendThenRead(head: readonly string[], size: number): Promise<string> {
  const socket = connect(port, '127.0.0.1');
  socket.pause();
  socket.write(`${[...head, 'Host: 127.0.0.1', 'Connection: close', `Content-Length: ${size}`].join('\r\n')}\r\n\r\n`);
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.write(Buffer.alloc(size, 0x20), (error) => { if (!error) resolve(); });
  });
  const chunks: Buffer[] = [];
  for await (const part of socket) chunks.push(part);
  return Buffer.concat(chunks).toString();
}
const large = await result('create_upload', { projectId: project.id, fileName: 'large.wav', sizeBytes: 100 * MIB });
const target = `${large.uploadPath}?offset=0 HTTP/1.1`;
const authorized = `Authorization: Bearer ${full.token}`;
for (const [head, status, code] of [
  [[`PUT ${target}`, 'Authorization: Bearer wrong', 'Content-Type: application/octet-stream'], 401, 'unauthenticated'],
  [[`PUT ${target}`, authorized, 'Content-Type: application/octet-stream'], 413, 'payload_too_large'],
  [[`POST ${API_PREFIX}/read_echo HTTP/1.1`, authorized, 'Content-Type: application/json'], 413, 'payload_too_large'],
  [[`POST ${API_PREFIX}/mcp HTTP/1.1`, authorized, 'Content-Type: application/json'], 413, 'payload_too_large'],
  [[`POST ${API_PREFIX}/nothing HTTP/1.1`, authorized], 404, 'not_found'],
] as const) {
  const answer = await sendThenRead(head, UPLOAD_CHUNK_BYTES * 3);
  assert.match(answer, new RegExp(`^HTTP/1.1 ${status} `));
  assert.equal(JSON.parse(answer.slice(answer.indexOf('\r\n\r\n'))).error.code, code);
}
assert.equal((await result('get_upload', { projectId: project.id, uploadId: large.upload.id })).upload.receivedBytes, 0);

// The connection stays usable after a refusal.
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
assertFailure(await send('POST', 'read_echo', { agent, headers: JSON_TYPE, body: Buffer.alloc(3 * MIB, 0x20) }), 413, 'payload_too_large');
// It is free when all of the refused body has left, which on a slow computer is after the answer.
for (let tries = 0; tries < 500 && !Object.keys(agent.freeSockets).length; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
const reused = open('GET', 'operations', { agent });
reused.end();
const [reusedAnswer] = await once(reused, 'response');
assert.equal(reusedAnswer.statusCode, 200);
assert.equal(reused.reusedSocket, true);
reusedAnswer.resume();
await once(reusedAnswer, 'end');
agent.destroy();

// Requests sent together on one connection take turns: a later one may build on what an earlier one changes.
const together = (first: string, second: string) => [[first, 'keep-alive'], [second, 'close']].map(([operation, connection]) => (
  `POST ${API_PREFIX}/${operation} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: ${connection}\r\n${authorized}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`
)).join('');
const pipelined = connect(port, '127.0.0.1');
const ranBeforeBoth = ran;
pipelined.write(together('edit_slowly', 'read_echo'));
assert((await text(pipelined)).includes(`{"ranMeanwhile":${ranBeforeBoth}}`));
assert.equal(ran, ranBeforeBoth + 1);

// A body without an end is answered at once and cut off after a while.
const endless = connect(port, '127.0.0.1');
endless.on('error', () => undefined);
endless.write(`POST ${API_PREFIX}/read_echo HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
const [firstBytes] = await once(endless, 'data');
assert.match(String(firstBytes), /^HTTP\/1\.1 401 /);
endless.resume();
const cutOff = new Promise<void>((resolve, reject) => {
  endless.once('close', () => resolve());
  setTimeout(reject, 20_000, new Error('the service must stop reading')).unref();
});
const block = Buffer.concat([Buffer.from(`${MIB.toString(16)}\r\n`), Buffer.alloc(MIB), Buffer.from('\r\n')]);
void (async () => {
  while (!endless.destroyed) await new Promise((resolve) => { endless.write(block, resolve); });
})();
await cutOff;

// Download.
const video = randomBytes(12 * MIB);
const render = join(TEST_ROOT, 'render.mp4');
await writeFile(render, video);
const artifact = await storeArtifact({
  projectId: project.id, jobId: upload.id, revision: project.revision, sourcePath: render, name: 'Première "cut"', media: EXPORT_MEDIA.h264,
});
const artifactPath = `artifacts/${project.id}/${artifact.id}`;
const whole = await send('GET', artifactPath, { token: limited.token });
assert.equal(whole.status, 200);
assert(whole.bytes.equals(video));
const FILE_HEADERS = {
  'content-type': 'video/mp4',
  'content-length': String(video.length),
  'accept-ranges': 'bytes',
  etag: `"${createHash('sha256').update(video).digest('hex')}"`,
  'x-content-type-options': 'nosniff',
};
const assertFileHeaders = ({ headers }: Answer, expected: Record<string, string> = FILE_HEADERS) => {
  for (const [name, value] of Object.entries(expected)) assert.equal(headers[name], value, name);
  assert.match(headers['content-disposition'] ?? '', /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''Premi%C3%A8re[^"]*\.mp4$/);
};
assertFileHeaders(whole);
const head = await send('HEAD', artifactPath);
assert.equal(head.status, 200);
assert.equal(head.bytes.length, 0);
assertFileHeaders(head);
for (const [range, start, end] of [['bytes=10-19', 10, 20], [`bytes=${video.length - 5}-`, video.length - 5, video.length], ['bytes=-7', video.length - 7, video.length]] as const) {
  const part = await send('GET', artifactPath, { headers: { Range: range } });
  assert.equal(part.status, 206);
  assert(part.bytes.equals(video.subarray(start, end)));
  assertFileHeaders(part, { ...FILE_HEADERS, 'content-length': String(end - start), 'content-range': `bytes ${start}-${end - 1}/${video.length}` });
}
const beyond = await send('GET', artifactPath, { headers: { Range: `bytes=${video.length}-` } });
assert.equal(beyond.status, 416);
assert.equal(beyond.headers['content-range'], `bytes */${video.length}`);
assertFailure(await send('GET', `artifacts/${project.id}/${upload.id}`), 404, 'not_found');
assertFailure(await send('GET', `artifacts/${other.id}/${artifact.id}`), 404, 'not_found');
assertFailure(await send('GET', `artifacts/${other.id}/${artifact.id}`, { token: limited.token }), 403, 'forbidden');
assertFailure(await send('GET', artifactPath, { token: uploader.token }), 403, 'forbidden');
const refusedHead = await send('HEAD', artifactPath, { token: uploader.token });
assert.equal(refusedHead.status, 403);
assert.equal(refusedHead.bytes.length, 0);

const leaving = open('GET', artifactPath);
leaving.end();
const [leavingAnswer] = await once(leaving, 'response');
await once(leavingAnswer, 'data');
leavingAnswer.on('error', () => undefined);
leaving.destroy();
await handled.at(-1);

// Deleted just before its file is opened: the answer is about that, not about the file.
await writeFile(render, video);
const doomed = await storeArtifact({
  projectId: project.id, jobId: upload.id, revision: project.revision, sourcePath: render, name: 'Doomed', media: EXPORT_MEDIA.h264,
});
server.prependOnceListener('request', (_req, res) => {
  const setHeader = res.setHeader.bind(res);
  res.setHeader = (name, value) => {
    if (name === 'ETag') for (const type of ['json', 'mp4']) rmSync(join(artifactStore.directory(project.id), `${doomed.id}.${type}`));
    return setHeader(name, value);
  };
});
const tooLate = await send('GET', `artifacts/${project.id}/${doomed.id}`);
assertFailure(tooLate, 404, 'not_found');
assert.deepEqual([tooLate.headers.etag, tooLate.headers['content-disposition']], [undefined, undefined]);

// Gone before the download starts. Then the file must not be opened, as nothing would close it.
server.once('request', (req) => req.socket.destroy());
await assert.rejects(send('GET', artifactPath));
await handled.at(-1);

// A disconnect reaches the operation that is running, and the request that waits behind it does not run.
const abandoned = connect(port, '127.0.0.1');
abandoned.write(together('read_wait', 'read_echo'));
const ranBeforeLeaving = ran;
const signal = await waiting.promise;
assert.equal(signal.aborted, false);
const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(10_000) });
abandoned.destroy();
await aborted;
await Promise.all(handled);
assert.equal(ran, ranBeforeLeaving);

// MCP clients use the same keys and operations.
const mcp = new Client({ name: 'verify', version: '1' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${API_PREFIX}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${limited.token}` } },
}));
assert.deepEqual((await mcp.listTools()).tools.map((tool) => tool.name), operations.map((entry: { name: string }) => entry.name));
assert.deepEqual((await mcp.callTool({ name: 'read_echo', arguments: { text: 'hé' } })).structuredContent, { text: 'hé' });
await mcp.close();

// Starting settles what an earlier run left behind; closing stops the exports.
const [jobId, orphanId] = [randomUUID(), randomUUID()];
await recordStore<StoredRecord & { status: string; request: object }>('jobs', () => null)
  .write({ id: jobId, projectId: project.id, createdAt: 1, status: 'running', request: { projectId: project.id } });
const orphanedRender = join(artifactStore.directory(project.id), `${orphanId}.mp4`);
await writeFile(orphanedRender, 'half');
const orphanedUpload = join(uploads.directory(project.id), orphanId);
await mkdir(orphanedUpload);
const contents = recordStore<StoredRecord>('proposal-contents', () => null);
await contents.write({ id: orphanId, projectId: project.id, createdAt: 1 });
const unfinishedRecord = join(contents.directory(project.id), `${randomUUID()}.json.1.tmp`);
await writeFile(unfinishedRecord, '{');
await recordStore<StoredRecord & { storedNames: string[] }>('imports', () => null)
  .write({ id: orphanId, projectId: project.id, createdAt: 1, storedNames: [`${orphanId}.wav`] });
const orphanedMedia = join(uploadDir(), `${orphanId}.wav`);
await mkdir(uploadDir(), { recursive: true });
await writeFile(orphanedMedia, 'half');
/** Stores an upload that nobody has touched since `updatedAt`, and returns its record. */
async function storeUpload(projectId: string, updatedAt = Date.now()): Promise<string> {
  const id = randomUUID();
  await uploads.write({
    id, projectId, fileName: 'take.wav', sizeBytes: 5, receivedBytes: 0, status: 'receiving',
    createdAt: updatedAt, updatedAt, createdBy: { id: 'operator', name: 'operator' },
  });
  return join(uploads.directory(projectId), `${id}.json`);
}
// Of a project deleted for good everything goes, also if another one resists; of one in the trash nothing.
const [stuck, purged, trashed] = [await createTestProject('Stuck'), await createTestProject('Purged'), await createTestProject('Trashed')];
const [stuckUpload, purgedUpload, trashedUpload] = [await storeUpload(stuck.id), await storeUpload(purged.id), await storeUpload(trashed.id)];
// What resists in a project that is still there keeps neither the service from starting nor other projects from working.
const stubborn = await createTestProject('Stubborn');
const stubbornUpload = await storeUpload(stubborn.id, 1);
const stubbornOrphan = join(uploads.directory(stubborn.id), orphanId);
await mkdir(stubbornOrphan);
for (const { id } of [stuck, stubborn]) chmodSync(uploads.directory(id), 0o500);
const resists = process.getuid?.() !== 0; // Nothing resists root.
await withAtomicProjectStore((store) => {
  const projects = store.readEntry('projects').value as Array<{ id: string }>;
  store.writeEntry('projects', projects.map((entry) => (entry.id === trashed.id ? { ...entry, deletedAt: 1 } : entry)));
  store.writeEntry(DELETED_PROJECTS_KV_KEY, { [stuck.id]: 1, [purged.id]: 1 });
});
// The lease of an edit whose service was killed would block its project for a while.
const claim = async (owner: string) => (await claimOfflineProjectOwnership(project.id, owner)).status;
assert.equal(await claim('headless-killed'), 'claimed');
assert.notEqual(await claim('next'), 'claimed');
mock.timers.enable({ apis: ['setInterval'] });
await api.start();
assert.equal(await claim('next'), 'claimed');
assert.throws(claimLibrary, { code: 'conflict' });
const { job } = await result('get_job', { projectId: project.id, jobId, waitSeconds: 20 });
assert.equal(job.status, 'failed');
assert.equal(job.error.code, 'service_restarted');
for (const path of [orphanedRender, orphanedUpload, orphanedMedia, unfinishedRecord]) assert(!existsSync(path), path);
assert.deepEqual(await contents.ids(project.id), []);
assert(!existsSync(uploads.directory(purged.id)) && !existsSync(purgedUpload) && existsSync(trashedUpload));
const { upload: { id: uploadId } } = await result('create_upload', { projectId: project.id, fileName: 'next.wav', sizeBytes: 5 });
await result('cancel_upload', { projectId: project.id, uploadId });
// A service that runs for months clears old uploads too.
const oldUpload = await storeUpload(project.id, 1);
mock.timers.tick(60 * 60 * 1000);
for (const end = Date.now() + 10_000; existsSync(oldUpload) && Date.now() < end;) await sleep(20);
assert(!existsSync(oldUpload) && existsSync(trashedUpload));
for (const path of [stuckUpload, stubbornUpload, stubbornOrphan]) assert.equal(existsSync(path), resists, path);
if (resists) for (const { id } of [stuck, stubborn]) chmodSync(uploads.directory(id), 0o700);
const complaints = logged.splice(0);
assert.equal(complaints.length > 0, resists);
for (const line of complaints) assert.match(line, /could not remove (?:old files|expired upload [\w-]+): .*EACCES/);
// A clean-up that fails is tried again an hour later. The service goes on.
await writeFile(uploads.directory(randomUUID()), 'not a folder');
const database = new DatabaseSync(join(runtimeProfile().rootDir, 'project-store-v1.sqlite3'));
const storePurged = database.prepare('UPDATE kv SET v = ? WHERE k = ?');
storePurged.run('unreadable', DELETED_PROJECTS_KV_KEY);
mock.timers.tick(60 * 60 * 1000);
for (const end = Date.now() + 10_000; logged.length < 2 && Date.now() < end;) await sleep(20);
storePurged.run('{}', DELETED_PROJECTS_KV_KEY);
database.close();
const [noProjects, noUploads, ...rest] = logged.splice(0);
assert.match(noProjects ?? '', /^\[headless\] could not look for old files: SyntaxError/);
assert.match(noUploads ?? '', /^\[headless\] could not look for old files: .*ENOTDIR/);
assert.deepEqual(rest, []);
await api.close();
mock.timers.reset();
assertFailure(await post('start_export', { projectId: project.id }), 503, 'unavailable');
claimLibrary()();
await assert.rejects(api.start(), { code: 'ENOTDIR' });
assert.match(readServiceLog({ level: 'error' }).at(-1)!.message, /^\[headless\] the service could not start: Error: ENOTDIR/);
assert.equal(logged.splice(0).length, 1);
claimLibrary()();

assert.deepEqual(logged, [], 'refusals and disconnects are not errors of the service');
await Promise.all(handled);
server.close();
server.closeAllConnections();
console.log('headless http.verify: ok');
