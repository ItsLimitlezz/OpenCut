// The log of the service: that no secret gets into its files or out of its operation, whatever form
// it has and wherever it comes from, that the files stay small, and that a broken disk stops nothing.
import { contextFor, createTestProject, OPERATOR_TOKEN, principal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { getKey, seedKeystore } from '../keystore.ts';
import { OPERATOR } from './contract.ts';
import { createDispatcher, toApiError } from './dispatch.ts';
import type { Script } from './job-test-kinds.ts';
import { getJob, startJob } from './jobs.ts';
import { exportRefusal } from './kinds/export.ts';
import { issueMachineKey } from './machine-keys.ts';
import { serviceOperations } from './operations/service.ts';
import { redactSecrets } from './redact.ts';
import { installServiceLog, logOutput, type LogEntry, readServiceLog } from './service-log.ts';

const FOLDER = join(TEST_ROOT, 'library', 'headless', 'logs');
const logFile = () => readFileSync(join(FOLDER, 'service.log'), 'utf8');
const printed: string[] = [];
const { log } = console;
console.error = console.warn = console.info = console.log = console.debug = (...line: unknown[]) => { printed.push(line.join(' ')); };
const dispatcher = createDispatcher(serviceOperations);
const read = async (args: object = {}, caller = principal(['operate'])) => (
  (await dispatcher.dispatch('read_service_log', args, contextFor(caller))).entries as LogEntry[]);

const random = () => randomBytes(24).toString('base64url');
// Also with what console.log takes for a placeholder.
const awkward = `$%s%d%${random()} "it's" a\\b\`/+=&%é${random()}`;
const lines = [random(), random()];
Object.assign(process.env, {
  OPENAI_API_KEY: awkward,
  GITHUB_TOKEN: random(),
  DEPLOY_PRIVATE_KEY: lines.join('\n'),
  HTTPS_PROXY: `http://someone:${encodeURIComponent('p@ss:word-of-proxy')}@proxy.example:8080`,
});
seedKeystore({ FAL_KEY: random(), PROXY_URL: 'http://someone:other-proxy-word@proxy.example' });
const { key: machine, token } = await issueMachineKey({ name: 'laptop', scopes: ['read'] });
/** Nobody told the service about these two. It has to recognise them by their form or by what is around them. */
const signature = random();
const jwt = ['{"alg":"HS256"}', '{"iss":"access"}', random()].map((part) => Buffer.from(part).toString('base64url')).join('.');
const known = [
  OPERATOR_TOKEN, token.split('.')[2]!, awkward, process.env.GITHUB_TOKEN!, getKey('FAL_KEY'), ...lines,
  'p@ss:word-of-proxy', 'p%40ss%3Aword-of-proxy', 'other-proxy-word',
];
const secrets = [...known, signature, jwt];
/** Not even a part of a secret may be left. */
function assertClean(text: string, where: string): void {
  for (const secret of secrets) {
    for (let start = 0; start + 9 <= secret.length; start += 1) {
      assert(!text.includes(secret.slice(start, start + 9)), `${where} has a part of secret ${secrets.indexOf(secret)}`);
    }
  }
}

const finish = installServiceLog('OpenChatCut test');
{
  const nested = (text: string) => new Error('outer', { cause: new Error('middle', { cause: new AggregateError([new Error(text)], 'inner') }) });
  for (const text of known) {
    console.info('%s %j %o', encodeURIComponent(text), text, encodeURIComponent(encodeURIComponent(text)));
    console.log(new URLSearchParams({ text }).toString(), Buffer.from(text).toString('base64'), Buffer.from(text).toString('base64url'));
  }
  for (const text of [
    ...known, token, `Bearer ${token}`, `https://bucket.example/a.mp4?X-Amz-Signature=${signature}&x=1`,
    `Basic ${Buffer.from(`user:${lines[0]}`).toString('base64')}`, `{"refresh_token":"${signature}"}`, `x-api-key: ${signature}`,
    `Cookie: a=1; session=${signature}`, `Authorization: Key ${signature}`, process.env.HTTPS_PROXY!, jwt,
  ]) {
    const json = JSON.stringify({ text });
    console.error('plain', text);
    console.error(nested(text));
    console.warn(json, JSON.stringify(json), JSON.stringify(JSON.stringify(json)), { json, deep: { headers: { authorization: text } } });
    console.debug(Buffer.from(text), new Uint8Array(Buffer.from(text)), [text], new Map([[text, text]]));
    // Where util.inspect cuts long texts, and where the log does. What comes before is gone by then, or the end would not show.
    for (const length of [9_980, 8 * 1024 - 5, 64 * 1024 - 20]) {
      const long = `https://x.example/?${'x'.repeat(length - 20)} ${text}`;
      console.error({ text: long });
      console.error(long);
    }
    console.error(`${'x '.repeat(4 * 1024 - 2)}${text}`);
  }
  // Addresses and headers as objects and lists, with a secret that has no form of its own.
  for (const name of ['sig', 'X-Amz-Signature', 'key']) {
    const address = new URL(`https://bucket.example/a.mp4?${name}=${signature}`);
    console.error(address, address.searchParams, { path: address.pathname + address.search }, `GET ${address.pathname}${address.search} failed`);
  }
  console.error(new Map([['authorization', `Key ${signature}`]]), new Headers({ 'x-api-key': signature }), ['x-api-key', signature], [['Cookie', `a=${signature}`]]);
  const all = logFile();
  assertClean(all, 'the log');
  assertClean(JSON.stringify(await read({ limit: 500 })), 'the operation');
  assertClean(printed.join('\n'), 'the terminal');
  assert(!/<Buffer [\da-f]/.test(all) && !all.includes([...Buffer.from(OPERATOR_TOKEN)].slice(0, 5).join(', ')), 'bytes are not printed as numbers');
  assert(all.includes('https://bucket.example/a.mp4[redacted]'), 'what is not secret stays');
  assert(all.includes('plain [redacted]') && all.includes('middle') && all.includes('inner'));
}

// Ordinary messages stay readable.
for (const text of [
  `[headless] The record of machine key ${machine.id} is damaged`, `could not import /srv/footage/my-holiday-video-from-the-beach-2026-08.mp4: no such file`,
  `sha256 ${'0a1b'.repeat(16)}`, 'max_tokens: 100', 'Error: x\n    at run (file:///app/server/headless/jobs.ts:12:3)', 'pkg https://cdn.example/npm/pkg@1.0/x.js',
]) assert.equal(redactSecrets(text), text);

// A text made to be slow to search does not hold up the service.
for (const part of ['https://', '-eyJ', '<aa ', ' aa', 'Uint8Array(1) [', '\\', '%25', 'cookie: ', 'token="', '://a', '?a', '"token",', 'URLSearchParams {']) {
  const before = process.cpuUsage();
  redactSecrets(`<aa${part.repeat(64 * 1024 / part.length)}`);
  const { user } = process.cpuUsage(before);
  assert(user < 500_000, `${JSON.stringify(part)} took ${user / 1000} ms`);
}

// A worker prints and throws a secret that only the service knows, in pieces.
{
  const { id: projectId } = await createTestProject();
  await import('./job-test-kinds.ts');
  const trace = join(TEST_ROOT, randomUUID());
  writeFileSync(`${trace}.text`, [...known, jwt].join(' and '));
  const { id } = await startJob('scripted', { projectId, acts: ['print'], trace } satisfies Script, principal(['edit']));
  assert.equal((await getJob(projectId, id, 60_000, new AbortController().signal)).status, 'failed');
  const mine = (await read({ limit: 500 })).filter(({ message }) => message.includes(id));
  assert.deepEqual(mine.map(({ level, message }) => [level, message.slice(0, 14)]), [
    ['warn', `[job ${id}]`.slice(0, 14)], ['warn', `[job ${id}]`.slice(0, 14)], ['error', '[headless] job'],
  ], 'what it wrote to both of its outputs, and how it ended');
  assert(mine.every(({ message }) => message.includes('[redacted] and [redacted]')));
  assertClean(logFile(), 'the log of a worker');
  assertClean(printed.join('\n'), 'the terminal');

  // A line without end does not fill the memory, and is not cut in the middle of a secret.
  const output = new PassThrough();
  logOutput(output, '[long]');
  for (let sent = 0; sent < 200_000; sent += 10_000) output.write('y'.repeat(10_000));
  output.end(`${OPERATOR_TOKEN}\nnext\rlast`);
  await once(output, 'close');
  assert.deepEqual((await read({ limit: 3 })).map(({ message }) => message), ['[long] (left out a line that is too long)', '[long] next', '[long] last']);
}

// A key that was replaced stays secret, and one that becomes known later leaves what was written before.
{
  const [old, late] = [random(), random()];
  seedKeystore({ FAL_KEY: old });
  console.info('used');
  seedKeystore({});
  console.info(`old ${old}`, `late ${late}`);
  assert(!logFile().includes(old));
  assert(logFile().includes(late));
  process.env.LATE_TOKEN = late;
  assert.match((await read({ limit: 1 }))[0]!.message, /^old \[redacted\] late \[redacted\]$/);
}

// The operation is for whoever has the scope, and tells no folders. The details of a failure are there under its errorId.
{
  const failure = new Error(`ENOENT: open '${TEST_ROOT}/library/a b/clip.mp4' and ${homedir()}/x/y.json`);
  const { details } = toApiError(failure, 'read_echo');
  const [entry] = await read({ limit: 1, level: 'error' });
  assert(entry!.message.includes(`read_echo failed (${details!.errorId as string}): Error: ENOENT`));
  assert(!entry!.message.includes(TEST_ROOT) && !/file:|\/home\/|\/headless\/service-log/.test(entry!.message), entry!.message);
  assert(logFile().includes(TEST_ROOT), 'the operator sees them in the file');
  assert(Math.abs(entry!.time - Date.now()) < 60_000);
  assert.equal((await read({ limit: 1 }, OPERATOR)).length, 1);
  await refused(read({}, principal(['read', 'edit', 'export'])), 'forbidden', /"operate" scope/);
  await refused(read({}, principal(['operate'], 'one-project')), 'forbidden', /limited to one project/);
  await refused(read({ limit: 501 }), 'invalid_request');
  // Clients hear the messages of the exporter.
  assert.equal(exportRefusal(new Error(`Cannot load https://x.example/a.mp4?sig=${signature} with ${OPERATOR_TOKEN}`)).message,
    'Cannot load https://x.example/a.mp4[redacted] with [redacted]');
}

// Levels, order, and lines that a crash or somebody else left.
{
  for (const [index, level] of (['info', 'warn', 'error', 'info'] as const).entries()) console[level](`entry ${index}`);
  appendFileSync(join(FOLDER, 'service.log'), '\nnot JSON\n{"time":1,"level":"fatal","message":"x"}\n{"time":1,"lev');
  finish();
  const began = printed.length;
  console.error('not in the log');
  // Such as a worker that is slow to end.
  const output = new PassThrough();
  logOutput(output, '[late]');
  output.end(`${OPERATOR_TOKEN}\n`);
  await once(output, 'close');
  assert.deepEqual(printed.slice(began), ['not in the log', '[late] [redacted]']);
  assert(!logFile().includes('[late]'));
  const again = installServiceLog('OpenChatCut next');
  const texts = async (args: object) => (await read(args)).map(({ message }) => message);
  const [started, ...before] = (await texts({ limit: 6 })).reverse();
  assert.match(started!, /^OpenChatCut next started, process \d+$/);
  assert.deepEqual(before.reverse(), ['entry 0', 'entry 1', 'entry 2', 'entry 3', 'OpenChatCut test stopped'], 'half a line costs no other');
  assert.deepEqual(await texts({ limit: 2, level: 'warn' }), ['entry 1', 'entry 2']);
  assert.deepEqual(await texts({ limit: 1, level: 'error' }), ['entry 2']);
  console.info('\u001b[31mred\u0000\tand\nmore');
  assert.deepEqual(await texts({ limit: 1 }), ['[31mred\tand\nmore'], 'nothing that controls a terminal');
  again();
}

// The files are private and never use more than 25 MB, and the newest entries are in them.
if (process.platform !== 'win32') assert.deepEqual([statSync(FOLDER).mode & 0o777, statSync(join(FOLDER, 'service.log')).mode & 0o777], [0o700, 0o600]);
{
  const end = installServiceLog('OpenChatCut long');
  for (let index = 0; index < 5000; index += 1) console.info(`${index} ${'text '.repeat(1500)}`);
  const files = readdirSync(FOLDER);
  assert.deepEqual(files.sort(), ['service.1.log', 'service.2.log', 'service.3.log', 'service.4.log', 'service.log']);
  for (const file of files) assert(statSync(join(FOLDER, file)).size <= 5 * 1024 * 1024);
  const newest = readServiceLog({ limit: 1000 });
  assert.deepEqual(newest.map(({ message }) => Number.parseInt(message, 10)), Array.from({ length: 1000 }, (_, index) => 4000 + index), 'also across files');

  // The files move on while somebody reads. No entry comes twice.
  let count = 0;
  const fill = () => console.info(`${count += 1} ${'text '.repeat(1500)}`);
  while (statSync(join(FOLDER, 'service.log')).size < 5 * 1024 * 1024 - 9_000 || count < 1000) fill();
  let isRead = false;
  const reading = (async () => readServiceLog({ limit: 1000 }))().finally(() => { isRead = true; });
  while (!isRead) {
    fill();
    await setImmediate();
  }
  const numbers = (await reading).map(({ message }) => Number.parseInt(message, 10));
  assert.deepEqual([numbers.length, new Set(numbers).size], [1000, 1000]);

  // A log that cannot be written is said once, and the next line tries again.
  rmSync(FOLDER, { recursive: true });
  writeFileSync(FOLDER, '');
  printed.length = 0;
  console.error('one');
  console.error('two');
  assert.deepEqual([printed[0], printed.length, printed[2]], ['one', 3, 'two']);
  assert.match(printed[1]!, /cannot write the service log: Error: E/);
  rmSync(FOLDER);
  console.error('three');
  assert.deepEqual(readServiceLog({}).map(({ message }) => message), ['three']);
  end();
}
mkdirSync(FOLDER, { recursive: true });
log('headless service-log.verify: ok');
