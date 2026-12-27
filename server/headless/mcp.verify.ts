import { principal } from './test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, LATEST_PROTOCOL_VERSION, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  ApiError, defineOperation, ERROR_STATUS, type JsonObject, type Operation, type OperationContext, type Principal,
} from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { handleHeadlessMcp } from './mcp.ts';

const operation = (
  name: string,
  run: Operation['run'],
  options: Partial<Operation> = {},
): Operation => defineOperation({
  name,
  description: `Description of ${name}`,
  scope: 'read',
  access: 'open',
  mutates: false,
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string', description: 'Any text.' } },
    additionalProperties: false,
  },
  run,
  ...options,
});

let seen: OperationContext | undefined;
let waiting: (signal: AbortSignal) => void = () => {};
const echo = operation('read_echo', async (args, context) => {
  seen = context;
  return { echo: args.text ?? null };
});
const dispatcher = createDispatcher([
  echo,
  operation('change_it', async () => ({ changed: true }), { scope: 'edit', mutates: true }),
  operation('read_stale', async () => {
    throw new ApiError('stale_revision', 'Read it again.', { currentRevision: 'r2' });
  }),
  operation('read_missing', async () => { throw new ApiError('not_found', 'No such thing.'); }),
  operation('render_two', async () => ({
    revision: 'r1',
    images: [{ frame: 7, mediaType: 'image/jpeg', data: 'c2V2ZW4=' }, { frame: 2, mediaType: 'image/jpeg', data: 'dHdv' }],
  })),
  operation('read_broken', async () => { throw new Error('/secret/path exploded'); }),
  operation('read_wait', (_args, { signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({}), { once: true });
    waiting(signal);
  })),
]);
const logged: unknown[][] = [];
console.error = (...line: unknown[]) => { logged.push(line); };

let caller: Principal = principal(['read', 'edit']);
let handled: Promise<void> = Promise.resolve();
const http = createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  handled = handleHeadlessMcp(req, res, { identify: async () => caller, dispatcher });
  handled.catch((error: unknown) => {
    if (error instanceof ApiError) res.writeHead(ERROR_STATUS[error.code]).end(error.code);
    else res.destroy();
  });
});
await once(http.listen(0, '127.0.0.1'), 'listening');
const url = new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);

const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
async function post(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...HEADERS, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text, headers: response.headers };
}
const call = (id: number, name: string, args?: JsonObject) => (
  { jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...(args ? { arguments: args } : {}) } }
);

// The SDK's own client: handshake, discovery, results and failures.
const client = new Client({ name: 'verify', version: '1' });
await client.connect(new StreamableHTTPClientTransport(url));
assert.match(client.getInstructions() ?? '', /stale_revision/);
const { tools } = await client.listTools();
assert.deepEqual(tools.map((tool) => tool.name), dispatcher.visibleTo(caller).map((visible) => visible.name));
assert.deepEqual(tools[0], {
  name: echo.name, description: echo.description, inputSchema: echo.inputSchema, annotations: { readOnlyHint: true },
});
assert.equal(tools.find((tool) => tool.name === 'change_it')?.annotations?.readOnlyHint, false);

assert.deepEqual(await client.callTool({ name: 'read_echo', arguments: { text: 'hé' } }), {
  content: [{ type: 'text', text: '{"echo":"hé"}' }],
  structuredContent: { echo: 'hé' },
});
await handled;
assert.equal(seen?.principal, caller);
assert.equal(seen?.signal.aborted, false, 'a normal end is not a disconnect');
assert.deepEqual((await client.callTool({ name: 'read_echo' })).structuredContent, { echo: null }, 'arguments are optional');

// Images are for looking at, so their bytes come as images and nowhere as text.
const listed = { revision: 'r1', images: [{ frame: 7, mediaType: 'image/jpeg' }, { frame: 2, mediaType: 'image/jpeg' }] };
assert.deepEqual(await client.callTool({ name: 'render_two' }), {
  content: [
    { type: 'text', text: JSON.stringify(listed) },
    { type: 'image', data: 'c2V2ZW4=', mimeType: 'image/jpeg' },
    { type: 'image', data: 'dHdv', mimeType: 'image/jpeg' },
  ],
  structuredContent: listed,
});

async function failure(name: string, args: JsonObject = {}): Promise<{ code: string; message: string; details?: JsonObject }> {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true);
  const [content] = result.content as Array<{ text: string }>;
  assert.deepEqual(JSON.parse(content!.text), result.structuredContent);
  return (result.structuredContent as { error: { code: string; message: string } }).error;
}
assert.deepEqual(await failure('read_stale'), {
  code: 'stale_revision', message: 'Read it again.', details: { currentRevision: 'r2' },
});
assert.deepEqual(await failure('read_missing'), { code: 'not_found', message: 'No such thing.' });
assert.equal((await failure('read_echo', { wrong: 1 })).code, 'invalid_request');
const internal = await failure('read_broken');
assert.equal(internal.code, 'internal');
assert(!JSON.stringify(internal).includes('secret'));
assert.equal(logged.splice(0).length, 1);

const unknownTool = (error: unknown) => error instanceof McpError && error.code === ErrorCode.InvalidParams && /no_such_tool/.test(error.message);
await assert.rejects(client.callTool({ name: 'no_such_tool' }), unknownTool);

// Every request is judged by the key it came with.
caller = principal(['read']);
assert(!(await client.listTools()).tools.some((tool) => tool.name === 'change_it'));
const forbidden = await failure('change_it');
assert.equal(forbidden.code, 'forbidden');
assert.match(forbidden.message, /"edit"/);
await assert.rejects(client.callTool({ name: 'no_such_tool' }), unknownTool);
await client.close();

// Raw protocol. No handshake is needed, because nothing is kept between requests.
const single = await post(call(1, 'read_echo', { text: 'a' }));
assert.equal(single.status, 200);
assert.equal(single.body.result.structuredContent.echo, 'a');
assert.equal(single.headers.get('cache-control'), 'no-store');
assert.equal(single.headers.get('mcp-session-id'), null);

const batch = await post([
  call(1, 'read_echo', { text: 'a' }),
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  call(2, 'no_such_tool'),
  call(3, 'read_stale'),
]);
assert.deepEqual(batch.body.map((entry: any) => [entry.id, entry.error?.code ?? entry.result.isError ?? 'ok']), [
  [1, 'ok'], [2, ErrorCode.InvalidParams], [3, true],
]);
const cancelled = await post([
  call(1, 'read_echo', { text: 'a' }),
  { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
]);
assert.equal(cancelled.body.result.structuredContent.echo, 'a', 'a cancelled call in a batch must not leave the request open');

const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
assert.equal(notification.status, 202);
assert.equal(notification.body, '');
assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'no/such' })).body.error.code, ErrorCode.MethodNotFound);
for (const params of [undefined, {}, { name: 'read_echo', arguments: null }]) {
  const reply = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
  assert.equal(reply.body.error.code, ErrorCode.InvalidParams);
}
seen = undefined;
for (const bad of [[], [call(1, 'read_echo'), call(1, 'read_echo')]]) {
  const reply = await post(bad);
  assert.equal(reply.status, 400);
  assert.deepEqual([reply.body.id, reply.body.error.code], [null, ErrorCode.InvalidRequest]);
}
assert.equal(seen, undefined, 'a refused batch runs nothing');
for (const bad of ['{"jsonrpc":', 'null', '3', '{}', '[1]', '{"jsonrpc":"1.0","id":1,"method":"ping"}']) {
  const reply = await post(bad);
  assert.equal(reply.status, 400, bad);
  assert.equal(reply.body.jsonrpc, '2.0', bad);
  assert.equal(reply.body.error.code, ErrorCode.ParseError, bad);
}

const initialize = (protocolVersion: string) => post({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion, capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
});
assert.equal((await initialize('1999-01-01')).body.result.protocolVersion, LATEST_PROTOCOL_VERSION);
const mismatch = await post(call(1, 'read_echo'), { 'mcp-protocol-version': '1999-01-01' });
assert.equal(mismatch.status, 400);
assert.match(mismatch.body.error.message, /protocol version/);
assert.equal((await post(call(1, 'read_echo'), { accept: 'text/html' })).status, 406);

// What is wrong with the body itself is left to the HTTP layer.
assert.deepEqual(await post('{}', { 'content-type': 'text/plain' }).then(({ status, body }) => [status, body]), [415, 'unsupported_media_type']);

// A client that goes away aborts its call, and the handler still settles.
const started = new Promise<AbortSignal>((resolve) => { waiting = resolve; });
const leaving = request(url, { method: 'POST', headers: HEADERS });
leaving.on('error', () => {});
leaving.end(JSON.stringify(call(1, 'read_wait')));
const signal = await started;
assert.equal(signal.aborted, false);
leaving.destroy();
await handled;
assert.equal(signal.aborted, true);

// So does one that goes away in the middle of its body.
const arrived = once(http, 'request');
const partial = request(url, { method: 'POST', headers: { ...HEADERS, 'content-length': '100' } });
partial.on('error', () => {});
partial.write('{"jsonrpc"');
await arrived;
partial.destroy();
await assert.rejects(handled);

assert.equal((await post(call(1, 'read_echo'))).status, 200, 'still serving');
assert.deepEqual(logged, []);
http.closeAllConnections();
http.close();
console.log('headless mcp.verify: ok');
