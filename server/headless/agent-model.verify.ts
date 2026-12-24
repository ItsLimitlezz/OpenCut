// The model that a headless run calls: straight to the provider with the key from the settings,
// with errors that hold no secret, and within the budget of the run. The provider is a local fake.
import './test-library.ts';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { generateText, streamText } from 'ai';
import { LLM_PROVIDER_PRESETS, llmProviderConfigNames, type LlmProvider } from '../../shared/llm-providers.ts';
import { createDirectLanguageModel, RunBudgetError, type RunUsage, withRunBudget } from '../agent-runs/direct-model.ts';
import { classifyLlmFailure } from '../agent-runs/llm-retry.ts';
import { seedKeystore } from '../keystore.ts';
import { getServerLikeModel, mockModel, usageOf } from './agent-test-model.ts';

const CANARY = 'canary-7f3a9c51e2';
interface Reply { readonly status: number; readonly headers?: Record<string, string>; readonly body: string }
interface Call { readonly url: string; readonly headers: IncomingHttpHeaders; readonly body: Record<string, any> }
const REFUSED: Reply = { status: 400, body: '{}' };
let reply: Reply = REFUSED;
const calls: Call[] = [];
const provider = createServer(async (req, res) => {
  const body = req.method === 'POST' ? await json(req) as Call['body'] : {};
  calls.push({ url: req.url!, headers: req.headers, body });
  res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(reply.body);
}).listen(0, '127.0.0.1');
await new Promise((resolve) => provider.once('listening', resolve));
const origin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

function configure(id: LlmProvider, baseUrl = `${origin}/api`, apiKey = CANARY): void {
  const names = llmProviderConfigNames(id);
  seedKeystore({ [names.apiKey]: apiKey, [names.baseUrl]: baseUrl });
}

/** The error that a run would get, which is the one a stream reports and not one that it throws. */
async function failureOf(id: LlmProvider, answer: Reply, stream = true): Promise<Error> {
  configure(id);
  reply = answer;
  const options = { model: createDirectLanguageModel(id, 'model-1', 'responses'), prompt: 'cut', maxRetries: 0 };
  let failure: unknown;
  if (stream) {
    for await (const part of streamText({ ...options, onError: () => {} }).fullStream) {
      if (part.type === 'error') failure ??= part.error;
    }
  } else failure = await generateText(options).catch((error) => error);
  assert(failure instanceof Error, `${id}: no error`);
  const everything = JSON.stringify([failure, failure.message, failure.stack, String(failure.cause)]);
  assert(!everything.includes(CANARY), `${id}: the key is in the error`);
  return failure;
}

try {
  // Each provider gets its own key in its own header, at the address from the settings.
  for (const { id, protocol } of LLM_PROVIDER_PRESETS) {
    if (id === 'xai-oauth') continue;
    configure(id, `${origin}/api/?tenant=a%20b`);
    for (const mode of ['chat', 'responses'] as const) {
      reply = REFUSED;
      calls.length = 0;
      const model = createDirectLanguageModel(id, 'model-1', mode);
      assert.equal(model.provider, getServerLikeModel(id, mode).provider, `${id}: another protocol than in the editor`);
      await assert.rejects(generateText({ model, prompt: 'cut', maxRetries: 0 }), /HTTP 400\)/, id);
      assert.equal(calls.length, 1, id);
      const { url, headers } = calls[0]!;
      const path: string = protocol === 'anthropic' ? '/messages'
        : protocol === 'google' ? '/models/model-1:generateContent'
        : id === 'xai' || (id === 'openai' && mode === 'responses') ? '/responses' : '/chat/completions';
      assert.equal(url.split('?')[0], `/api${path}`, id);
      assert.equal(new URL(url, origin).searchParams.get('tenant'), 'a b', id);
      const [header, value] = protocol === 'anthropic' ? ['x-api-key', CANARY]
        : protocol === 'google' ? ['x-goog-api-key', CANARY] : ['authorization', `Bearer ${CANARY}`];
      assert.equal(headers[header!], value, id);
      assert.equal(headers.origin, undefined, id);
      assert.equal(JSON.stringify(headers).split(CANARY).length, 2, `${id}: the key is sent once`);
    }
  }

  // What is not set up fails before any request.
  calls.length = 0;
  configure('anthropic', '', '');
  assert.throws(() => createDirectLanguageModel('anthropic', 'model-1', 'responses'), /LLM_ANTHROPIC_API_KEY/);
  configure('anthropic', 'file:///etc');
  assert.throws(() => createDirectLanguageModel('anthropic', 'model-1', 'responses'), /LLM_ANTHROPIC_BASE_URL/);
  for (const address of [`http://user:${CANARY}@127.0.0.1/v1`, 'no address']) {
    configure('anthropic', address);
    assert.throws(() => createDirectLanguageModel('anthropic', 'model-1', 'responses'),
      (error: Error) => /LLM_ANTHROPIC_BASE_URL/.test(error.message) && !error.message.includes(CANARY));
  }
  configure('anthropic', undefined, `${CANARY}\u2026`); // As copied from a page that shortens it.
  assert.throws(() => createDirectLanguageModel('anthropic', 'model-1', 'responses'),
    (error: Error) => /LLM_ANTHROPIC_API_KEY/.test(error.message) && !error.message.includes(CANARY));
  configure('xai-oauth');
  assert.throws(() => createDirectLanguageModel('xai-oauth', 'model-1', 'responses'), /LLM_XAI_API_KEY/);
  configure('ollama', `${origin}/api`, '');
  await assert.rejects(generateText({ model: createDirectLanguageModel('ollama', 'm', 'chat'), prompt: 'cut', maxRetries: 0 }));
  assert.deepEqual(calls.map(({ headers }) => headers.authorization), [undefined], 'a local model needs no key');

  // Errors: the right class, so that the run retries, compacts or stops; and never the key.
  const echo = (message: string) => JSON.stringify({ type: 'error', error: { type: 'x', code: 'y', message: `${message} ${CANARY}` } });
  const words = 'max_tokens is wrong';
  const expected: ReadonlyArray<readonly [number, string, string, RegExp]> = [
    [401, 'bad key', 'AUTH', /_API_KEY/],
    [403, 'not yours', 'AUTH', /_API_KEY/],
    [404, 'no model', 'INVALID_REQUEST', /model name/],
    [400, words, 'INVALID_REQUEST', /HTTP 400\): max_tokens is wrong \[REDACTED\]/],
    [400, 'prompt is too long: 213462 tokens > 200000 maximum', 'CONTEXT_WINDOW_EXCEEDED', /longer than/],
    [400, 'The input token count (12) exceeds the maximum number of tokens allowed (4).', 'CONTEXT_WINDOW_EXCEEDED', /longer than/],
    [429, 'slow down', 'RATE_LIMIT', /try again later/],
    [402, 'pay', 'QUOTA', /credit/],
    [503, 'overloaded', 'SERVER', /HTTP 503/],
  ];
  for (const id of ['anthropic', 'gemini', 'openai', 'mistral', 'openrouter'] as const) {
    for (const [status, text, code, message] of expected) {
      for (const stream of [true, false]) {
        const failure = await failureOf(id, { status, body: echo(text), headers: { 'retry-after': '7', 'x-echo': CANARY } }, stream);
        const { code: actual, retryAfterMs } = classifyLlmFailure(failure);
        assert.equal(actual, code, `${id} ${status} ${text}`);
        if (code === 'RATE_LIMIT') assert.equal(retryAfterMs, 7000);
        // These answer with a body of their own shape, of which the SDK then reads only the status.
        if (status !== 400 || code !== 'INVALID_REQUEST' || id === 'openai' || id === 'openrouter' || id === 'anthropic') {
          assert.match(failure.message, message, `${id} ${status}`);
        }
      }
    }
  }
  // An error in the middle of a stream that began well.
  const sse = (...events: object[]): Reply => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  });
  const chunk = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'Hi' } }] };
  const gone = await failureOf('openrouter', sse(chunk, { error: { code: 502, message: `gone ${CANARY}` } }));
  assert.equal(classifyLlmFailure(gone).code, 'SERVER');
  assert.match((await failureOf('openrouter', sse(chunk, { error: { message: `gone ${CANARY}` } }))).message, /usable answer: gone \[REDACTED\]/);
  const long = await failureOf('openrouter', sse(chunk, { error: { code: 'context_length_exceeded', message: 'too much' } }));
  assert.equal(classifyLlmFailure(long).code, 'CONTEXT_WINDOW_EXCEEDED');
  const start = { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 0 } } };
  const busy = { type: 'error', error: { type: 'overloaded_error', message: `busy ${CANARY}` } };
  assert.equal(classifyLlmFailure(await failureOf('anthropic', sse(start, busy))).code, 'SERVER');
  assert.equal(classifyLlmFailure(await failureOf('anthropic', sse(start,
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, busy))).code, 'SERVER');

  // A redirect would take the key to another address.
  calls.length = 0;
  assert.match((await failureOf('anthropic', { status: 307, body: '', headers: { location: `${origin}/elsewhere` } })).message, /HTTP 307/);
  assert.deepEqual(calls.map(({ url }) => url), ['/api/messages']);

  // Nobody answers.
  configure('openai', 'http://127.0.0.1:1/v1');
  const unreachable = await generateText({
    model: createDirectLanguageModel('openai', 'm', 'chat'), prompt: 'cut', maxRetries: 0,
  }).catch((error) => error);
  assert.equal(classifyLlmFailure(unreachable).code, 'TRANSPORT', unreachable.message);

  // The proxy from the settings gets the https requests.
  const tunnels: unknown[] = [];
  const proxy = createServer().on('connect', (req, socket) => { tunnels.push(req.url); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => proxy.once('listening', resolve));
  seedKeystore({
    LLM_ANTHROPIC_API_KEY: CANARY,
    LLM_ANTHROPIC_BASE_URL: 'https://provider.invalid/v1',
    PROXY_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
  });
  await assert.rejects(generateText({
    model: createDirectLanguageModel('anthropic', 'm', 'chat'), prompt: 'cut', maxRetries: 0, abortSignal: AbortSignal.timeout(20_000),
  }), /did not give a usable answer: Cannot connect/);
  proxy.close();
  assert.deepEqual(tunnels, ['provider.invalid:443']);

  // Budget: the count is reported before the request, the tokens after it.
  const text = (words: string, usage = usageOf(100, 10)) => ({ text: words, usage });
  const seen: RunUsage[] = [];
  let model = mockModel([text('one'), text('two'), text('three')]);
  let limited = withRunBudget(model, { maxRequests: 2, maxTokens: 10_000 }, (usage) => { seen.push(usage); });
  const run = (options: { readonly stream?: boolean; readonly prompt?: string; readonly maxOutputTokens?: number } = {}) => {
    const request = { model: limited, prompt: options.prompt ?? 'cut', maxOutputTokens: options.maxOutputTokens ?? 1000, maxRetries: 0 };
    return options.stream ? Promise.resolve(streamText({ ...request, onError: () => {} }).consumeStream({ onError: (error) => { throw error; } }))
      : generateText(request);
  };
  await run();
  await run({ stream: true });
  assert.deepEqual(seen.map(({ requests, inputTokens, outputTokens }) => [requests, inputTokens, outputTokens]),
    [[1, 0, 0], [1, 100, 10], [2, 100, 10], [2, 200, 20]]);
  assert.deepEqual(seen.at(-1), { requests: 2, inputTokens: 200, outputTokens: 20, costUsd: null, estimated: false });
  await assert.rejects(run(), (error) => error instanceof RunBudgetError && /all 2 model requests/.test(error.message)
    && classifyLlmFailure(error).code === 'UNKNOWN');
  assert.equal(model.doGenerateCalls.length + model.doStreamCalls.length, 2);

  // The totals go on where an earlier attempt stopped.
  model = mockModel([text('one')]);
  limited = withRunBudget(model, { maxRequests: 3, maxTokens: 10_000, used: seen.at(-1)! }, (usage) => { seen.push(usage); });
  await run();
  assert.equal(seen.at(-1)!.requests, 3);
  assert.equal(seen.at(-1)!.inputTokens, 300);
  await assert.rejects(run(), RunBudgetError);

  // If the count cannot be saved, or a limit is broken, nothing is sent.
  for (const [budget, onUsage] of [
    [{ maxRequests: 3, maxTokens: 10_000 }, async () => { throw new Error('disk full'); }],
    [{ maxRequests: Number.NaN, maxTokens: 10_000 }, () => {}],
    [{ maxRequests: 3, maxTokens: Number.NaN }, () => {}],
    [{ maxRequests: 3, maxTokens: 10_000, maxCostUsd: Number.NaN, rates: { input: 1, output: 1 } }, () => {}],
  ] as const) {
    model = mockModel([text('one')]);
    limited = withRunBudget(model, budget, onUsage);
    await assert.rejects(run());
    assert.equal(model.doGenerateCalls.length, 0);
  }

  // Tokens: an answer gets no more than what is left, and a prompt that does not fit is not sent.
  model = mockModel([text('one'), text('two')]);
  limited = withRunBudget(model, { maxRequests: 9, maxTokens: 1000 }, () => {});
  await run({ maxOutputTokens: 5000 });
  const cap = (model.doGenerateCalls[0] as LanguageModelV4CallOptions).maxOutputTokens!;
  assert(cap > 900 && cap < 1000, `${cap}`);
  await assert.rejects(run({ prompt: 'word '.repeat(1000) }), /1000 tokens/);
  assert.equal(model.doGenerateCalls.length, 1);
  // A picture counts as one, not as its base64.
  const image = { type: 'file' as const, mediaType: 'image/png', data: new Uint8Array(200_000) };
  limited = withRunBudget(model, { maxRequests: 9, maxTokens: 5000 }, () => {});
  await generateText({ model: limited, messages: [{ role: 'user', content: [image] }], maxRetries: 0 });

  // Providers that report nothing, and answers that break off, are estimated and not free.
  for (const [parts, stream] of [
    [{ text: 'word '.repeat(80), usage: usageOf(undefined, undefined) }, true],
    [{ text: 'word '.repeat(80), usage: usageOf(undefined, undefined) }, false],
    [{ text: 'word '.repeat(80), usage: usageOf(500, undefined) }, false],
    [{ text: 'word '.repeat(80), breakOff: 'failed' }, true],
    [{ text: 'word '.repeat(80), breakOff: 'ended' }, true],
  ] as const) {
    model = mockModel([parts]);
    limited = withRunBudget(model, { maxRequests: 9, maxTokens: 10_000 }, (usage) => { seen.push(usage); });
    await run({ stream, prompt: 'word '.repeat(400) }).catch(() => undefined);
    const last = seen.at(-1)!;
    assert(last.estimated && last.inputTokens >= 500 && last.outputTokens >= 100, `${JSON.stringify(parts).slice(-60)} ${JSON.stringify(last)}`);
  }

  // The same over HTTP: an answer with status 200 that is of no use may have cost something, a refusal did not.
  configure('openrouter');
  for (const [answer, tokens] of [[{ status: 200, body: '<html>' }, true], [{ status: 503, body: '{}' }, false]] as const) {
    reply = answer;
    limited = withRunBudget(createDirectLanguageModel('openrouter', 'm', 'chat'), { maxRequests: 9, maxTokens: 10_000 }, (usage) => { seen.push(usage); });
    await assert.rejects(run());
    assert.equal(seen.at(-1)!.requests, 1);
    assert.equal(seen.at(-1)!.inputTokens > 0, tokens, `HTTP ${answer.status}`);
  }

  // Cost, with and without prices for the cache.
  assert.throws(() => withRunBudget(mockModel([]), { maxRequests: 1, maxTokens: 1, maxCostUsd: 1 }, () => {}), /prices/);
  for (const [cache, cost] of [[{}, 3 + 1.5], [{ cacheRead: 0.3, cacheWrite: 4 }, 0.6 + 0.15 + 1.2 + 1.5]] as const) {
    model = mockModel([text('one', usageOf(1_000_000, 100_000, { cacheRead: 500_000, cacheWrite: 300_000 }))]);
    limited = withRunBudget(model, { maxRequests: 9, maxTokens: 9e6, maxCostUsd: 4.6, rates: { input: 3, output: 15, ...cache } },
      (usage) => { seen.push(usage); });
    await run({ maxOutputTokens: 1e6 });
    assert(Math.abs(seen.at(-1)!.costUsd! - cost) < 1e-9, `${seen.at(-1)!.costUsd}`);
    const output = (model.doGenerateCalls[0] as LanguageModelV4CallOptions).maxOutputTokens!;
    assert(output > 306_000 && output <= 4.6 / 15 * 1e6, `${output}`);
  }
  limited = withRunBudget(mockModel([]), { maxRequests: 9, maxTokens: 9e6, maxCostUsd: 4.5, rates: { input: 3, output: 15 },
    used: { requests: 1, inputTokens: 1e6, outputTokens: 1e5, costUsd: null, estimated: false } }, () => {});
  await assert.rejects(run(), /\$4\.5/, 'tokens from before the prices were set cost too');
} finally {
  provider.close();
  provider.closeAllConnections();
}
console.log('agent-model.verify: direct requests, errors without secrets and budgets passed');
