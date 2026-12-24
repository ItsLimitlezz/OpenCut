// The remote client against real servers on local ports, above all when things go
// wrong: what a caller can rely on is the exit code, the report, and whether a
// lost answer may have changed something.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { isolateVerifyHome } from '../shared/verify-home.ts';
import { parseCommandLine } from './args.ts';
import { CliError } from './errors.ts';
import { createRemoteClient, remoteTarget } from './remote-client.ts';

const HOME = mkdtempSync(join(tmpdir(), 'occ-remote-client-'));
process.on('exit', () => rmSync(HOME, { recursive: true, force: true }));
isolateVerifyHome(HOME);
const SETTINGS = [
  'OCC_URL', 'OCC_TOKEN_FILE', 'OPENCHATCUT_PORT', 'OPENCHATCUT_MCP_TOKEN', 'OPENCHATCUT_MCP_TOKEN_FILE',
  'OPENCHATCUT_DEV_PROFILE_ID', 'OPENCHATCUT_DATA_DIR',
];
for (const name of SETTINGS) delete process.env[name];

const TOKEN = 'occ1.verify.secret-token';
const TOKEN_FILE = join(HOME, 'machine.token');
writeFileSync(TOKEN_FILE, `${TOKEN}\n`);

interface Report {
  readonly code: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
}

/** The failure of `work`, after checking what holds for every failure. */
async function failureOf(work: Promise<unknown>, exitCode: number): Promise<CliError> {
  const error = await work.then(() => assert.fail('expected a failure'), (reason: unknown) => reason);
  assert.ok(error instanceof CliError, String(error));
  assert.equal(error.exitCode, exitCode, error.message);
  assert.doesNotMatch(`${error.stack} ${JSON.stringify(error.report)}`, /secret/);
  return error;
}

async function reportOf(work: Promise<unknown>, exitCode: number): Promise<Report> {
  const { message, report } = await failureOf(work, exitCode);
  assert.equal(report?.message, message);
  return report as unknown as Report;
}

const servers: Server[] = [];
async function listen(server: Server): Promise<number> {
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

let answer: RequestListener;
let requests = 0;
const port = await listen(createServer((req, res) => {
  requests += 1;
  answer(req, res);
}));
const origin = `http://127.0.0.1:${port}`;
const client = createRemoteClient({ origin, token: TOKEN });

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function bodyOf(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// --- Where to connect, and with which token ---------------------------------

const target = (...argv: string[]) => remoteTarget(parseCommandLine(argv));

for (const [given, expected] of [
  ['https://edit.example.com', 'https://edit.example.com'],
  ['https://edit.example.com:8443/', 'https://edit.example.com:8443'],
  ['http://127.0.0.1:15199', 'http://127.0.0.1:15199'],
  ['http://localhost:15199', 'http://localhost:15199'],
  ['http://[::1]:15199', 'http://[::1]:15199'],
] as const) {
  assert.deepEqual(await target('--url', given, '--token-file', TOKEN_FILE), { origin: expected, token: TOKEN });
}
for (const url of [
  '', 'edit.example.com', 'ftp://127.0.0.1', 'https://user:secret@edit.example.com',
  'https://edit.example.com/api', 'https://edit.example.com/?key=secret', 'https://edit.example.com/#secret',
]) {
  assert.match((await failureOf(target('--url', url, '--token-file', TOKEN_FILE), 2)).message, /without a path/, url);
}
for (const url of ['http://edit.example.com', 'http://192.168.1.4:5199', 'http://127.0.0.1.example.com', 'http://localhost.example.com']) {
  assert.match((await failureOf(target('--url', url, '--token-file', TOKEN_FILE), 2)).message, /https.*SSH tunnel/, url);
}

assert.equal((await target('--url', origin, '--token-file', TOKEN_FILE, '--timeout', '90')).timeoutMs, 90_000);
for (const timeout of ['0', '-1', '1.5', '10s', '99999999999']) {
  await failureOf(target('--url', origin, '--token-file', TOKEN_FILE, `--timeout=${timeout}`), 2);
}

// People pass the token itself where its file belongs. reportOf checks that it is not repeated.
for (const path of [join(HOME, 'missing'), TOKEN]) {
  assert.match((await reportOf(target('--url', origin, '--token-file', path), 4)).message, /Cannot read the token file/);
}
for (const content of ['', '\n', 'secret one', 'secret\nsecret', 'secret\u00e9']) {
  const path = join(HOME, 'bad.token');
  writeFileSync(path, content);
  assert.match((await reportOf(target('--url', origin, '--token-file', path), 4)).message, /one token/);
}

// Without a URL: this machine's service, whose token is read but never made.
const operatorFile = join(HOME, '.openchatcut', 'mcp-token');
assert.match((await reportOf(target(), 4)).message, /occ serve/);
assert.equal(existsSync(operatorFile), false);
mkdirSync(join(HOME, '.openchatcut'));
writeFileSync(operatorFile, 'stored-operator\n');
assert.deepEqual(await target(), { origin: 'http://127.0.0.1:5199', token: 'stored-operator' });
process.env.OPENCHATCUT_MCP_TOKEN = 'operator-from-env';
process.env.OPENCHATCUT_PORT = '6200';
assert.deepEqual(await target(), { origin: 'http://127.0.0.1:6200', token: 'operator-from-env' });
assert.equal((await target('--token-file', TOKEN_FILE)).token, TOKEN);
for (const given of ['', '80@edit.example.com', '99999']) {
  process.env.OPENCHATCUT_PORT = given;
  assert.match((await failureOf(target(), 2)).message, /OPENCHATCUT_PORT/, given);
}
delete process.env.OPENCHATCUT_PORT;
process.env.OPENCHATCUT_MCP_TOKEN = 'secret\nsecret';
assert.match((await reportOf(target(), 4)).message, /OPENCHATCUT_MCP_TOKEN must contain one token/);
process.env.OPENCHATCUT_MCP_TOKEN = 'operator-from-env';

// With a URL, even a local one, the operator token is out of reach.
assert.match((await failureOf(target('--url', origin), 2)).message, /--token-file/);
process.env.OCC_URL = origin;
assert.match((await failureOf(target(), 2)).message, /--token-file/);
process.env.OCC_TOKEN_FILE = TOKEN_FILE;
assert.deepEqual(await target(), { origin, token: TOKEN });
assert.equal((await target('--url', 'https://edit.example.com')).origin, 'https://edit.example.com');
for (const name of SETTINGS) delete process.env[name];
process.env.OPENCHATCUT_MCP_TOKEN_FILE = TOKEN_FILE;
assert.equal((await target()).token, TOKEN);
delete process.env.OPENCHATCUT_MCP_TOKEN_FILE;

// --- Requests as the service sees them ---------------------------------------

answer = async (req, res) => {
  const { authorization, 'content-type': type, 'content-length': length } = req.headers;
  const body = await bodyOf(req);
  assert.equal(Number(length ?? 0), body.length);
  sendJson(res, 200, { ok: true, result: { method: req.method, url: req.url, authorization, type, body: body.toString() } });
};
const authorization = `Bearer ${TOKEN}`;
assert.deepEqual(await client.call('create_project', { name: 'Übung' }), {
  method: 'POST', url: '/api/headless/v1/create_project', authorization, type: 'application/json', body: '{"name":"Übung"}',
});
assert.equal((await client.call('../x?y', {})).url, '/api/headless/v1/..%2Fx%3Fy');
assert.deepEqual(await client.operations(), {
  method: 'GET', url: '/api/headless/v1/operations', authorization, body: '',
});
assert.deepEqual(await client.putChunk('p1', 'u1', 8, Buffer.from('bytes')), {
  method: 'PUT', url: '/api/headless/v1/uploads/p1/u1?offset=8', authorization, type: 'application/octet-stream', body: 'bytes',
});

const FILE = Buffer.from('0123456789');
answer = (req, res) => {
  assert.equal(req.url, '/api/headless/v1/artifacts/p1/a1');
  const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  if (start === 0) res.writeHead(200).end(FILE);
  else res.writeHead(206, { 'Content-Range': `bytes ${start}-9/10` }).end(FILE.subarray(start));
};
assert.deepEqual(await bodyOf(await client.getArtifact('p1', 'a1', 0)), FILE);
assert.deepEqual(await bodyOf(await client.getArtifact('p1', 'a1', 4)), FILE.subarray(4));
// Bytes from another position than asked for would corrupt a continued download.
answer = (_req, res) => res.writeHead(200).end(FILE);
assert.equal((await reportOf(client.getArtifact('p1', 'a1', 4), 6)).code, 'invalid_response');
answer = (_req, res) => res.writeHead(206, { 'Content-Range': 'bytes 2-9/10' }).end(FILE);
assert.equal((await reportOf(client.getArtifact('p1', 'a1', 4), 6)).code, 'invalid_response');
answer = (_req, res) => sendJson(res, 404, { ok: false, error: { code: 'not_found', message: 'No artifact a1.' } });
assert.equal((await reportOf(client.getArtifact('p1', 'a1', 0), 1)).code, 'not_found');
answer = (_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>Log in</h1>');
assert.equal((await reportOf(client.getArtifact('p1', 'a1', 0), 6)).code, 'invalid_response');

// --- Failures the service reports --------------------------------------------

for (const [code, status, exitCode] of [
  ['invalid_request', 400, 2], ['stale_revision', 409, 3], ['conflict', 409, 3], ['project_busy', 409, 3],
  ['unauthenticated', 401, 4], ['forbidden', 403, 4], ['not_found', 404, 1], ['edit_rejected', 422, 1],
  ['internal', 500, 1], ['a_later_code', 418, 1], ['constructor', 400, 1],
] as const) {
  answer = (_req, res) => sendJson(res, status, { ok: false, error: { code, message: 'Said plainly.', details: { a: [1] } } });
  assert.deepEqual(await reportOf(client.call('apply_edit', {}), exitCode), { code, message: 'Said plainly.', details: { a: [1] } });
}

answer = (req, res) => sendJson(res, 401, {
  ok: false,
  error: { code: 'unauthenticated', message: `Bad ${req.headers.authorization}`, details: { [TOKEN]: [req.headers.authorization] } },
});
assert.deepEqual(await reportOf(client.operations(), 4), {
  code: 'unauthenticated', message: 'Bad Bearer [token]', details: { '[token]': ['Bearer [token]'] },
});

// A service may refuse a large body before it has read it.
answer = (req, res) => {
  sendJson(res, 413, { ok: false, error: { code: 'payload_too_large', message: 'Too large.' } });
  req.resume();
};
assert.equal((await reportOf(client.putChunk('p1', 'u1', 0, Buffer.alloc(8 * 1024 * 1024)), 1)).code, 'payload_too_large');

// --- Answers from something else ---------------------------------------------

const html = (status: number): RequestListener => (_req, res) => {
  res.writeHead(status, { 'Content-Type': 'text/html' }).end('<h1>Hello</h1>');
};
const json = (status: number, body: unknown): RequestListener => (_req, res) => sendJson(res, status, body);
for (const [what, foreign] of Object.entries<RequestListener>({
  html: html(200),
  'html error': html(404),
  'other json': json(200, { status: 'up' }),
  'other error': json(403, { error: 'Private service' }),
  'no result': json(200, { ok: true }),
  'failure without text': json(400, { ok: false, error: { code: 'x' } }),
  'success with an error status': json(404, { ok: true, result: {} }),
  list: json(200, []),
  nothing: json(200, null),
  // Never finished: the client must not wait for the end.
  'endless page': (_req, res) => res.writeHead(200, { 'Content-Type': 'text/event-stream' }).write(': hi\n'),
  // Node reports neither a response nor an error for this one.
  upgrade: (_req, res) => res.socket?.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'),
})) {
  answer = foreign;
  const { code, message, details } = await reportOf(client.call('apply_edit', {}), 6);
  assert.equal(code, 'invalid_response', what);
  assert.match(message, /Check the service URL/, what);
  assert.equal(details, undefined, what);
}

let followed = 0;
const elsewhere = await listen(createServer((_req, res) => {
  followed += 1;
  sendJson(res, 200, { ok: true, result: {} });
}));
for (const status of [301, 302, 307, 308]) {
  answer = (_req, res) => res.writeHead(status, { Location: `http://127.0.0.1:${elsewhere}/` }).end();
  assert.match((await reportOf(client.call('list_projects', {}), 6)).message, /redirect/);
}
assert.equal(followed, 0);

for (const [what, unclear] of Object.entries<RequestListener>({
  // A gateway's own error says nothing about what the service behind it did.
  'gateway error': html(504),
  'cut off, but closed normally': (_req, res) => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":'),
  'not http': (_req, res) => res.socket?.end('+OK\r\n'),
})) {
  answer = unclear;
  const { code, message, details } = await reportOf(client.call('apply_edit', {}), 6);
  assert.equal(code, 'invalid_response', what);
  assert.match(message, /Check the service URL.*not known/, what);
  assert.deepEqual(details, { outcomeUnknown: true }, what);
  assert.equal((await reportOf(client.call('read_timeline', {}), 6)).details, undefined, what);
}

// --- Lost connections ----------------------------------------------------------

const closed = createTcpServer();
const closedPort = await listen(closed);
closed.close();
const nobody = createRemoteClient({ origin: `http://127.0.0.1:${closedPort}`, token: TOKEN });
const refused = await reportOf(nobody.call('apply_edit', {}), 6);
assert.equal(refused.code, 'unreachable');
assert.match(refused.message, /ECONNREFUSED.*Nothing was sent/);
assert.equal(refused.details, undefined);

const drop: RequestListener = (req) => { req.resume().once('end', () => req.socket.destroy()); };
const cut: RequestListener = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
  res.write('{"ok":true,', () => res.socket?.resetAndDestroy());
};
const cutHeaders: RequestListener = (_req, res) => res.socket?.end('HTTP/1.1 200 OK\r\nContent-');
for (const broken of [drop, cut, cutHeaders]) {
  answer = broken;
  for (const [operation, check] of Object.entries({
    apply_edit: 'read_timeline', create_project: 'list_projects', import_assets: 'list_assets',
    complete_upload: 'list_uploads', import_upload: 'list_assets', propose_edit: 'list_proposals', approve_proposal: 'list_proposals',
    approve_action: 'list_approvals', reject_action: 'list_approvals', answer_question: 'list_questions',
    save_version: 'list_versions', restore_version: 'read_timeline', delete_version: 'list_versions', start_export: 'list_jobs', cancel_job: 'list_jobs', delete_artifact: 'list_artifacts',
  })) {
    requests = 0;
    const { code, message, details } = await reportOf(client.call(operation, {}), 6);
    assert.equal(requests, 1, `${operation} must be sent once`);
    assert.equal(code, 'connection_lost');
    assert.match(message, new RegExp(`not known.* ${check} `));
    assert.deepEqual(details, { outcomeUnknown: true });
  }
  for (const operation of ['list_projects', 'get_job', 'read_timeline', 'inspect', 'describe_tools']) {
    const { code, message, details } = await reportOf(client.call(operation, {}), 6);
    assert.equal(code, 'connection_lost');
    assert.doesNotMatch(message, /not known/);
    assert.equal(details, undefined);
  }
  assert.match((await reportOf(client.putChunk('p1', 'u1', 0, FILE), 6)).message, /not known.* get_upload /);
}

// --- Time limits ---------------------------------------------------------------

const silent: RequestListener = (req) => { req.resume(); };
const stalls: RequestListener = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.write('{');
};
const hurried = createRemoteClient({ origin, token: TOKEN, timeoutMs: 100 });
for (const slow of [silent, stalls]) {
  answer = slow;
  for (const call of [
    () => client.call('apply_edit', {}, { timeoutMs: 100 }),
    () => hurried.call('apply_edit', {}),
  ]) {
    const { code, message, details } = await reportOf(call(), 6);
    assert.equal(code, 'timeout');
    assert.match(message, /within 0\.1 seconds.*not known/);
    assert.deepEqual(details, { outcomeUnknown: true });
  }
}

// The limit ends with the headers of an artifact, however long the file takes.
answer = (_req, res) => {
  res.writeHead(200).write('slow ');
  setTimeout(() => res.end('file'), 250);
};
assert.equal((await bodyOf(await hurried.getArtifact('p1', 'a1', 0))).toString(), 'slow file');

/** Runs `work` on a clock that this file moves. */
async function withClock(work: () => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await work();
  } finally {
    mock.timers.reset();
  }
}

// Once connected, the service may take as long as it needs.
await withClock(async () => {
  const arrived = new Promise<ServerResponse>((resolve) => { answer = (_req, res) => resolve(res); });
  const result = client.call('import_assets', {});
  const res = await arrived;
  mock.timers.tick(60 * 60 * 1000);
  sendJson(res, 200, { ok: true, result: { slow: true } });
  assert.deepEqual(await result, { slow: true });
});

// Accepts connections but never answers the TLS handshake, so nothing is ever sent.
const mute = createTcpServer((socket) => { socket.on('error', () => undefined); });
const muteOrigin = `https://127.0.0.1:${await listen(mute)}`;
await withClock(async () => {
  const accepted = once(mute, 'connection');
  const result = reportOf(createRemoteClient({ origin: muteOrigin, token: TOKEN }).call('apply_edit', {}), 6);
  await accepted;
  mock.timers.tick(30_000);
  const { code, message } = await result;
  assert.equal(code, 'unreachable');
  assert.match(message, /within 30 seconds.*Nothing was sent/);
});

// --- https -----------------------------------------------------------------------

const [keyFile, certFile] = [join(HOME, 'key.pem'), join(HOME, 'cert.pem')];
const made = spawnSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
  '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', keyFile, '-out', certFile,
]);
if (made.status === 0) {
  const cert = readFileSync(certFile, 'utf8');
  let seen = 0;
  const tls = createTlsServer({ key: readFileSync(keyFile), cert }, (req, res) => {
    seen += 1;
    sendJson(res, 200, { ok: true, result: { url: req.url } });
  });
  const remote = createRemoteClient({ origin: `https://127.0.0.1:${await listen(tls)}`, token: TOKEN });
  // A certificate nobody vouches for: the token must not be sent.
  assert.equal((await reportOf(remote.call('apply_edit', {}), 6)).code, 'unreachable');
  assert.equal(seen, 0);
  setDefaultCACertificates([...getCACertificates(), cert]);
  assert.deepEqual(await remote.operations(), { url: '/api/headless/v1/operations' });
} else {
  console.log('remote client: openssl is missing, https with a real certificate was not checked');
}

for (const server of servers) server.close();
console.log('remote client verified');
