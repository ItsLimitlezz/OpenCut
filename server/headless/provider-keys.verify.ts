// The mounted file with provider keys: what the service takes from it and what stops a start.
import { MEDIA_ROOT, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadProviderKeys } from './provider-keys.ts';

const CANARY = 'canary-91d0c7be44';
const file = join(TEST_ROOT, 'provider-keys.env');
const places = `AGENT_IMPORT_ROOTS=/elsewhere\nMEDIA_DIR=/elsewhere\nOPENCHATCUT_SKILLS_DIR=/elsewhere\nR2_BUCKET=elsewhere\n`;
writeFileSync(file, `# Keys\r\nLLM_ANTHROPIC_API_KEY="${CANARY}" \r\nPROXY_URL=http://proxy:3128\r\nLLM_OPENAI_API_KEY=\r\nHOME=/elsewhere\n${places}`);

assert.deepEqual(loadProviderKeys(), {}, 'no file is a service without providers');
assert.deepEqual(loadProviderKeys(file), { LLM_ANTHROPIC_API_KEY: CANARY, PROXY_URL: 'http://proxy:3128' });

const refused = (path: string, message: RegExp) => assert.throws(() => loadProviderKeys(path), (error: Error) => {
  assert.match(error.message, message);
  return !error.message.includes(CANARY);
});
refused(join(TEST_ROOT, 'missing'), /ENOENT.*OPENCHATCUT_PROVIDER_KEYS_FILE/);
refused(TEST_ROOT, /EISDIR/); // Docker makes a folder where a mounted file is missing.
const wrong = join(TEST_ROOT, 'wrong.env');
writeFileSync(wrong, `ANTHROPIC_API_KEY=${CANARY}\n${places}`);
refused(wrong, /LLM_ANTHROPIC_API_KEY=/);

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

console.log('provider-keys.verify: known settings, media places and refused files passed');
