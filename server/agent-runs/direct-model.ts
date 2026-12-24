// Language models for runs that no editor hosts. They call the provider themselves, with the key
// from the settings, where the editor's runs go through its /llm proxy. The proxy also replaces what
// a provider says in an error, because that can repeat a key, so this file does it too.
import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';
import { APICallError, wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import {
  isLocalLlmProvider,
  llmProviderConfigNames,
  llmProviderPreset,
  type LlmProvider,
  type OpenAiApiMode,
} from '../../shared/llm-providers';
import { estimateTextTokens, MODEL_MEDIA_TOKEN_ESTIMATE } from '../../src/agent/context-compaction';
import { redactTextForAgentRuntime } from '../../src/agent/runtime-artifact';
import { getKey, type KeyName } from '../keystore';
import { resolveLlmProviderConfig } from '../llm-config';
import { proxyDispatcher } from '../outbound-proxy';
import { createConnectedLanguageModel } from './model';

const MAX_REASON_LENGTH = 300;
const CONTEXT_OVERFLOW = /context[ _](?:length|limit|window)|(?:prompt|input) is too long|tokens?\b.*exceed|exceed.*tokens?\b/i;

/** Like the proxy: keeps the query of a configured base URL and uses the outbound proxy for https. */
function providerFetch(query: URLSearchParams): typeof fetch {
  return (input, init) => {
    const url = new URL(String(input));
    for (const [name, value] of query) url.searchParams.append(name, value);
    const dispatcher = url.protocol === 'https:' ? proxyDispatcher() : undefined;
    // fetch would send headers such as x-api-key along to wherever a redirect points.
    const options = { ...init, redirect: 'manual' as const, ...(dispatcher ? { dispatcher } : {}) };
    return fetch(url, options);
  };
}

interface ProviderFailure {
  readonly message?: string;
  readonly code?: unknown;
  readonly statusCode?: number;
  readonly responseBody?: string;
  readonly responseHeaders?: Record<string, string>;
}

/** Turns what a provider reported into an English error that names the next step and holds no key. */
function failureDescriber(provider: LlmProvider, apiKey: string) {
  const { label } = llmProviderPreset(provider);
  const names = llmProviderConfigNames(provider);
  const scrub = (text: string) => (
    redactTextForAgentRuntime(apiKey ? text.replaceAll(apiKey, '[REDACTED]') : text).slice(0, MAX_REASON_LENGTH));

  return (failure: ProviderFailure): Error => {
    const reason = scrub(failure.message || 'no reason given');
    const { code, responseHeaders } = failure;
    // Some gateways put the HTTP status only into the code of an error in the stream.
    let status = failure.statusCode ?? (typeof code === 'number' ? code : 0);
    const overflow = [0, 400, 413, 422].includes(status)
      && CONTEXT_OVERFLOW.test(`${failure.message} ${String(code)} ${failure.responseBody ?? ''}`);
    if (overflow) status = 400;
    if (status < 300 || status > 599) {
      const text = `${label} did not give a usable answer: ${reason}`;
      return APICallError.isInstance(failure)
        ? new APICallError({ message: text, url: '', requestBodyValues: {}, statusCode: failure.statusCode })
        : new Error(text);
    }
    let message = `${label} refused the request (HTTP ${status}): ${reason}`;
    if (overflow) message = `The conversation is longer than the model at ${label} accepts.`;
    else if (status === 401 || status === 403) message = `${label} refused the key (HTTP ${status}). Check ${names.apiKey} and what the key may do.`;
    else if (status === 402 || status === 429) message = `${label} refused the request (HTTP ${status}): too many requests, or no credit left. Check the account or try again later.`;
    else if (status === 404) message = `${label} does not know the model or the address (HTTP 404). Check the model name and ${names.baseUrl}.`;
    else if (status >= 500) message = `${label} is not available at the moment (HTTP ${status}). Try again later or use another model.`;
    const retryAfter = responseHeaders?.['retry-after'];
    return new APICallError({
      message,
      url: '',
      requestBodyValues: {},
      statusCode: status,
      ...(retryAfter ? { responseHeaders: { 'retry-after': retryAfter } } : {}),
      // classifyLlmFailure reads the body to find out that history has to be compacted.
      ...(overflow ? { responseBody: 'maximum context length' } : {}),
    });
  };
}

function describedFailures(describe: (failure: ProviderFailure) => Error): LanguageModelMiddleware {
  const rethrow = (error: unknown): never => { throw APICallError.isInstance(error) ? describe(error) : error; };
  return {
    wrapGenerate: async ({ doGenerate }) => doGenerate().then(undefined, rethrow),
    wrapStream: async ({ doStream }) => {
      const { stream, ...rest } = await doStream().then(undefined, rethrow);
      return {
        ...rest,
        stream: stream.pipeThrough(new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
          transform(part, controller) {
            controller.enqueue(part.type !== 'error' ? part : {
              type: 'error',
              error: describe(typeof part.error === 'object' && part.error ? part.error : { message: String(part.error) }),
            });
          },
        })),
      };
    },
  };
}

/**
 * A model that calls the provider directly. Throws at once, before any request, if the provider is
 * not set up, so a caller can use this to check that before it creates a run.
 */
export function createDirectLanguageModel(
  provider: LlmProvider,
  modelId: string,
  apiMode: OpenAiApiMode,
): LanguageModelV4 {
  const { label } = llmProviderPreset(provider);
  const names = llmProviderConfigNames(provider);
  if (provider === 'xai-oauth') {
    throw new Error('A Grok subscription works only in the editor. Use the provider xai with LLM_XAI_API_KEY.');
  }
  const { apiKey, baseUrl } = resolveLlmProviderConfig(provider, (name) => getKey(name as KeyName));
  if (!apiKey && !isLocalLlmProvider(provider)) {
    throw new Error(`${label} has no API key here. Set ${names.apiKey} in the provider keys file and restart the service.`);
  }
  // fetch refuses both of these too, but with an error that repeats the address or looks temporary.
  if (/[^\x21-\x7e]/.test(apiKey)) {
    throw new Error(`${names.apiKey} has a space or another character that no key has. Copy the key again and restart the service.`);
  }
  const base = URL.parse(baseUrl);
  if (!base || !/^https?:$/.test(base.protocol) || base.username || base.password) {
    throw new Error(`${names.baseUrl} must be an http or https address without a user name or password.`);
  }
  const query = new URLSearchParams(base.search);
  base.search = '';
  return wrapLanguageModel({
    model: createConnectedLanguageModel(provider, modelId, apiMode, {
      baseURL: base.href.replace(/\/$/, ''),
      ...(apiKey ? { apiKey } : {}),
      fetch: providerFetch(query),
    }),
    middleware: describedFailures(failureDescriber(provider, apiKey)),
  });
}

/** USD per million tokens. Without the cache rates, cached input costs as much as other input. */
export interface TokenRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** What a run has used up. Input includes the tokens that the provider read from its cache. */
export interface RunUsage {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** null without rates. */
  readonly costUsd: number | null;
  /** The provider did not report the tokens of some request, so they are partly a guess. */
  readonly estimated: boolean;
}

export interface RunBudget {
  readonly maxRequests: number;
  readonly maxTokens: number;
  /** Needs `rates`. */
  readonly maxCostUsd?: number;
  readonly rates?: TokenRates;
  /** What earlier attempts of the run used, as last given to `onUsage`. */
  readonly used?: RunUsage;
}

/** The run may not call the model again. The message says which limit it reached. */
export class RunBudgetError extends Error {
  override readonly name = 'RunBudgetError';
}

/** An answer cut off before this length is of no use, and some providers refuse to give one. */
const MIN_ANSWER_TOKENS = 256;

function costOf(rates: TokenRates, input: LanguageModelV4Usage['inputTokens'], total: number, output: number): number {
  const read = input.cacheRead ?? 0;
  const write = input.cacheWrite ?? 0;
  const cost = Math.max(0, total - read - write) * rates.input
    + read * (rates.cacheRead ?? rates.input)
    + write * (rates.cacheWrite ?? rates.input)
    + output * rates.output;
  return cost / 1e6;
}

const NO_CACHE = { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined };

/** Pictures and sound count as a fixed number: their base64 says nothing about their tokens. */
function estimateInputTokens({ prompt, tools }: LanguageModelV4CallOptions): number {
  let media = 0;
  const text = JSON.stringify([prompt, tools], (_key, value) => {
    if (value?.type !== 'file') return value;
    media += 1;
    return undefined;
  });
  return estimateTextTokens(text) + media * MODEL_MEDIA_TOKEN_ESTIMATE;
}

/**
 * Refuses a request that the budget does not cover, and shortens the answer to what is left of it.
 * It sits in the model because retries and summaries call the model too. `onUsage` gets the totals
 * before each request, so that a crash cannot lose it, and again when its tokens are known. If
 * `onUsage` fails, the request is not made.
 */
export function withRunBudget(
  model: LanguageModelV4,
  budget: RunBudget,
  onUsage: (usage: RunUsage) => void | Promise<void>,
): LanguageModelV4 {
  const { maxRequests, maxTokens, maxCostUsd, rates, used } = budget;
  if (maxCostUsd !== undefined && !rates) {
    throw new Error('A cost limit needs the prices of the model. Give the run a token limit instead, or set the prices.');
  }
  const spent = { requests: 0, inputTokens: 0, outputTokens: 0, estimated: false, ...used };
  let costUsd = rates ? used?.costUsd ?? costOf(rates, NO_CACHE, spent.inputTokens, spent.outputTokens) : null;
  const report = () => onUsage({ ...spent, costUsd });

  /** Counts a request and returns its options, together with what to call once it has ended. */
  const begin = async (params: LanguageModelV4CallOptions) => {
    // Written so that a limit that is not a number allows nothing.
    if (!(spent.requests < maxRequests)) {
      throw new RunBudgetError(`The run has made all ${maxRequests} model requests that its budget allows. Continue it with a larger budget or start a new run.`);
    }
    const input = estimateInputTokens(params);
    const wanted = params.maxOutputTokens;
    const enough = Math.min(wanted ?? MIN_ANSWER_TOKENS, MIN_ANSWER_TOKENS);
    const tokensLeft = maxTokens - spent.inputTokens - spent.outputTokens - input;
    if (!(tokensLeft >= enough)) {
      throw new RunBudgetError(`The next model request does not fit into the ${maxTokens} tokens of the budget of this run. Continue it with a larger budget or start a new run.`);
    }
    let outputLeft = tokensLeft;
    if (rates && maxCostUsd !== undefined) {
      const usdLeft = maxCostUsd - costUsd! - costOf(rates, NO_CACHE, input, 0);
      if (!(usdLeft >= costOf(rates, NO_CACHE, 0, enough))) {
        throw new RunBudgetError(`The next model request would cost more than what is left of the $${maxCostUsd} budget of this run. Continue it with a larger budget or start a new run.`);
      }
      if (rates.output > 0) outputLeft = Math.min(outputLeft, Math.floor(usdLeft / rates.output * 1e6));
    }
    spent.requests += 1;
    await report();
    let ended = false;
    return {
      params: { ...params, ...(wanted === undefined ? {} : { maxOutputTokens: Math.min(wanted, outputLeft) }) },
      /** `answer` is the text so far, for a provider that reports nothing or a request that broke off. */
      end: async (answer: string, usage?: LanguageModelV4Usage) => {
        if (ended) return;
        ended = true;
        const inputTokens = usage?.inputTokens.total || input;
        const outputTokens = usage?.outputTokens.total || estimateTextTokens(answer);
        spent.inputTokens += inputTokens;
        spent.outputTokens += outputTokens;
        if (!usage?.inputTokens.total || usage.outputTokens.total === undefined) spent.estimated = true;
        if (rates) costUsd! += costOf(rates, usage?.inputTokens ?? NO_CACHE, inputTokens, outputTokens);
        await report();
      },
    };
  };
  /**
   * A provider that refused or was not reached did nothing. After any other error, such as an answer
   * with status 200 that broke off, it may have done the work, so the input counts.
   */
  const failed = async (end: (answer: string) => Promise<void>, error: unknown): Promise<never> => {
    if (!APICallError.isInstance(error) || (error.statusCode && error.statusCode < 300)) await end('');
    throw error;
  };

  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ params, model: inner }) => {
        const call = await begin(params);
        const result = await inner.doGenerate(call.params).then(undefined, (error) => failed(call.end, error));
        await call.end(JSON.stringify(result.content), result.usage);
        return result;
      },
      wrapStream: async ({ params, model: inner }) => {
        const call = await begin(params);
        const { stream, ...rest } = await inner.doStream(call.params).then(undefined, (error) => failed(call.end, error));
        let answer = '';
        const brokenOff = () => call.end(answer);
        // A variable, because the DOM types do not know `cancel` yet. It also runs when the source fails.
        const counter = {
          async transform(part: LanguageModelV4StreamPart, controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) {
            if ('delta' in part && typeof part.delta === 'string') answer += part.delta;
            if (part.type === 'finish') await call.end(answer, part.usage);
            controller.enqueue(part);
          },
          flush: brokenOff,
          cancel: brokenOff,
        };
        return { ...rest, stream: stream.pipeThrough(new TransformStream(counter)) };
      },
    },
  });
}
