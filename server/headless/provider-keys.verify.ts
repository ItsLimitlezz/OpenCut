// The mounted file with provider keys: what the service takes from it and what stops a start.
import { MEDIA_ROOT, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ratesOf, setModelPrices } from './agent-models.ts';
import { loadModelPrices, loadProviderKeys, savedSettings } from './provider-keys.ts';

const CANARY = 'canary-91d0c7be44';
const file = join(TEST_ROOT, 'provider-keys.env');
const places = `AGENT_IMPORT_ROOTS=/elsewhere\nMEDIA_DIR=/elsewhere\nOPENCHATCUT_SKILLS_DIR=/elsewhere\nR2_BUCKET=elsewhere\n`;
writeFileSync(file, `# Keys\r\nLLM_ANTHROPIC_API_KEY="${CANARY}" \r\nPROXY_URL=http://proxy:3128\r\nLLM_OPENAI_API_KEY=\r\nHOME=/elsewhere\n${places}`);

assert.deepEqual(loadProviderKeys(), {}, 'no file is a service without providers');
assert.deepEqual(loadProviderKeys(file), { LLM_ANTHROPIC_API_KEY: CANARY, PROXY_URL: 'http://proxy:3128' });
assert.deepEqual(savedSettings(join(TEST_ROOT, 'missing')), {}, 'nothing was saved in the web editor yet');
assert.deepEqual(savedSettings(file), { ...loadProviderKeys(file), R2_BUCKET: 'elsewhere' }, 'there the same settings count, and the bucket');

const refused = (path: string, message: RegExp) => assert.throws(() => loadProviderKeys(path), (error: Error) => {
  assert.match(error.message, message);
  return !error.message.includes(CANARY);
});
refused(join(TEST_ROOT, 'missing'), /ENOENT.*OPENCHATCUT_PROVIDER_KEYS_FILE/);
refused(TEST_ROOT, /EISDIR/); // Docker makes a folder where a mounted file is missing.
const wrong = join(TEST_ROOT, 'wrong.env');
writeFileSync(wrong, `ANTHROPIC_API_KEY=${CANARY}\n${places}`);
refused(wrong, /LLM_ANTHROPIC_API_KEY=/);

// Prices stand in the same file. A mistake in them stops the start instead of making models look free.
const priced = join(TEST_ROOT, 'priced.env');
const price = { input: 3, output: 15, cacheRead: 0.3 };
const modelOf = (model: string) => ({ provider: 'anthropic', model }) as const;
writeFileSync(priced, `LLM_ANTHROPIC_API_KEY=${CANARY}\nAGENT_MODEL_PRICES='${JSON.stringify({ 'anthropic/m': price })}'\n`);
assert.equal(loadModelPrices(file), '');
assert.deepEqual(loadProviderKeys(priced), { LLM_ANTHROPIC_API_KEY: CANARY });
setModelPrices(loadModelPrices(priced));
assert.deepEqual([ratesOf(modelOf('m')), ratesOf(modelOf('toString'))], [price, undefined]);
for (const text of ['3', '{', '{"m":{"input":3,"output":15}}', '{"anthropic/m":{"input":3}}', '{"anthropic/m":{"input":-3,"output":15}}']) {
  assert.throws(() => setModelPrices(text), /AGENT_MODEL_PRICES must be JSON/, text);
}

// The service: a start-up check that always fails tells what the settings are by then.
const preload = join(TEST_ROOT, 'preload.mjs');
writeFileSync(preload, `
  import { registerHooks } from 'node:module';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: \`
        import { getKey } from '../../server/keystore.ts';
        export const checkRuntime = async () => [{ name: 'settings', ok: false,
          hint: ['LLM_ANTHROPIC_API_KEY', 'AGENT_IMPORT_ROOTS', 'MEDIA_DIR'].map(getKey).join('|') }];
        export const runDoctorCommand = 0;\` }
    : next(url, context) });
`);
const start = (keys: string) => spawnSync(process.execPath, [
  '--import', 'tsx', '--import', preload, join(import.meta.dirname, '../../cli/main.ts'), 'serve', '--port', '0',
], { encoding: 'utf8', env: { ...process.env, OPENCHATCUT_PROVIDER_KEYS_FILE: keys } });
const started = start(file);
assert.equal(started.status, 1);
assert(started.stderr.includes(`settings: ${CANARY}|${MEDIA_ROOT}|\n`), started.stderr);
const stopped = start(wrong);
assert.equal(stopped.status, 1);
assert.match(stopped.stderr, /provider keys file has none/);
assert.doesNotMatch(stopped.stderr, /unexpected failure|settings:/);
assert(!stopped.stderr.includes(CANARY));
writeFileSync(priced, `LLM_ANTHROPIC_API_KEY=${CANARY}\nAGENT_MODEL_PRICES=cheap\n`);
const mispriced = start(priced);
assert.equal(mispriced.status, 1);
assert.match(mispriced.stderr, /AGENT_MODEL_PRICES must be JSON/);

console.log('provider-keys.verify: known settings, media places and refused files passed');
