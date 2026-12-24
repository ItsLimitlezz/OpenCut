// The models that runs of the built-in agent can use: which providers the operator has set up, and
// what a model costs. Prices come from the operator only, because no list of them stays right.
import Ajv from 'ajv';
import {
  isLocalLlmProvider, LLM_PROVIDER_PRESETS, type LlmProvider, llmProviderConfigNames, normalizeOpenAiApiMode, type OpenAiApiMode,
} from '../../shared/llm-providers.ts';
import { MODEL_CAPABILITY_OVERRIDES_KEY } from '../../shared/model-capabilities.ts';
import { createDirectLanguageModel, type TokenRates } from '../agent-runs/direct-model.ts';
import { resolveServerRunCapabilities } from '../agent-runs/execution-plan.ts';
import { getKey, type KeyName } from '../keystore.ts';
import { resolveLlmProviderConfig } from '../llm-config.ts';
import { ApiError } from './contract.ts';
import { MODEL_PRICES } from './provider-keys.ts';

type ReadSetting = (name: string) => string;
const setting: ReadSetting = (name) => getKey(name as KeyName);

/** Providers that a run can call. A local one needs no key, but somebody must have named its address. */
export function configuredProviders(read: ReadSetting = setting): LlmProvider[] {
  return LLM_PROVIDER_PRESETS.map(({ id }) => id).filter((id) => {
    const names = llmProviderConfigNames(id);
    // The subscription xai-oauth works only in the editor.
    return id !== 'xai-oauth' && Boolean(read(isLocalLlmProvider(id) ? names.baseUrl : names.apiKey));
  });
}

export interface AgentModel {
  readonly provider: LlmProvider;
  readonly model: string;
}

export const openAiApiMode = (): OpenAiApiMode => normalizeOpenAiApiMode(getKey('LLM_OPENAI_API_MODE'));

export const supportsImages = ({ provider, model }: AgentModel): boolean => (
  resolveServerRunCapabilities(provider, 'api', model).supportsImages.value
);

/** The model for a new run, checked without calling the provider. */
export function chooseModel(wanted: { readonly provider?: string; readonly model?: string }): AgentModel {
  const configured = configuredProviders();
  const list = configured.join(', ');
  if (!configured.length) {
    throw new ApiError('unavailable', 'This service has no model provider, so it cannot run the built-in agent. The operator must add a key such as LLM_ANTHROPIC_API_KEY to the provider keys file and restart the service.');
  }
  const name = wanted.provider ?? (getKey('LLM_PROVIDER') || (configured.length === 1 ? configured[0] : undefined));
  if (name === undefined) throw new ApiError('invalid_request', `Name a provider. These are set up here: ${list}.`);
  const provider = configured.find((id) => id === name);
  if (!provider) throw new ApiError('unavailable', `The provider "${name}" is not set up on this service. Choose from: ${list}.`);
  const model = wanted.model ?? resolveLlmProviderConfig(provider, setting).model;
  if (!model) throw new ApiError('invalid_request', `Name a model. ${provider} has no default here.`);
  const { contextWindowTokens, supportsTools } = resolveServerRunCapabilities(provider, 'api', model);
  if (contextWindowTokens.estimated) {
    throw new ApiError('invalid_request', `The context window of the model "${model}" is not known here. Choose another model, or let the operator add it to ${MODEL_CAPABILITY_OVERRIDES_KEY}.`);
  }
  if (!supportsTools.value && !supportsTools.estimated) {
    throw new ApiError('invalid_request', `The model "${model}" cannot use tools, so it cannot edit. Choose another one.`);
  }
  try {
    createDirectLanguageModel(provider, model, openAiApiMode());
  } catch (error) {
    throw new ApiError('unavailable', (error as Error).message);
  }
  return { provider, model };
}

const price = { type: 'number', minimum: 0 };
const isPriceList = new Ajv({ strict: true }).compile<Record<string, TokenRates>>({
  type: 'object',
  propertyNames: { pattern: '^[^/\\s]+/\\S+$' },
  additionalProperties: {
    type: 'object',
    properties: { input: price, output: price, cacheRead: price, cacheWrite: price },
    required: ['input', 'output'],
    additionalProperties: false,
  },
});

let prices: Readonly<Record<string, TokenRates>> = {};

/** `text` maps "provider/model" to USD per million tokens. Empty for no prices. Throws if it is anything else. */
export function setModelPrices(text: string): void {
  let value: unknown = {};
  try {
    if (text) value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isPriceList(value)) {
    throw new Error(`${MODEL_PRICES} must be JSON on one line with USD per million tokens, such as {"openrouter/some-model":{"input":1,"output":2}}.`);
  }
  prices = value;
}

export function ratesOf({ provider, model }: AgentModel): TokenRates | undefined {
  const key = `${provider}/${model}`;
  return Object.hasOwn(prices, key) ? prices[key] : undefined;
}
