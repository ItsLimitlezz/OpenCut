import { existsSync, readFileSync } from 'node:fs';
import { parseEnvText } from '../env-text.ts';
import { KEY_NAMES } from '../keystore.ts';
import { runtimeProfile } from '../runtime-profile.ts';

// Settings of the editor that say where media is kept or may come from. Only the operator's own
// configuration decides that here: a file from another installation must not change it.
const PLACES: ReadonlySet<string> = new Set(['AGENT_IMPORT_ROOTS', 'MEDIA_DIR', 'OPENCHATCUT_DATA_DIR', 'OPENCHATCUT_SKILLS_DIR']);
export const MODEL_PRICES = 'AGENT_MODEL_PRICES';
export const isProviderSetting = (name: string) => !PLACES.has(name) && !name.startsWith('R2_');

const providerSettings = (values: Record<string, string>): Record<string, string> => (
  Object.fromEntries(KEY_NAMES.filter(isProviderSetting).flatMap((name) => (values[name] ? [[name, values[name]]] : [])))
);

/** The provider settings that an administrator saved in the web editor. */
export function savedProviderKeys(path = runtimeProfile().keystorePath): Record<string, string> {
  return existsSync(path) ? providerSettings(parseEnvText(readFileSync(path, 'utf8'))) : {};
}

function readLines(path: string): Record<string, string> {
  try {
    return parseEnvText(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the provider keys file (${(error as NodeJS.ErrnoException).code}). OPENCHATCUT_PROVIDER_KEYS_FILE must name a file that the service may read.`);
  }
}

/** What models cost, as text: a line of the same file that only the service knows. */
export function loadModelPrices(path = process.env.OPENCHATCUT_PROVIDER_KEYS_FILE): string {
  return path === undefined ? '' : readLines(path)[MODEL_PRICES] ?? '';
}

/**
 * The provider settings in a file of NAME=value lines, such as LLM_ANTHROPIC_API_KEY. Other names
 * in it are left out. Throws if a file is named and gives nothing.
 */
export function loadProviderKeys(path = process.env.OPENCHATCUT_PROVIDER_KEYS_FILE): Record<string, string> {
  if (path === undefined) return {};
  const keys = providerSettings(readLines(path));
  if (!Object.keys(keys).length) {
    throw new Error('The provider keys file has none of the settings for providers. It needs lines such as LLM_ANTHROPIC_API_KEY=...');
  }
  return keys;
}
