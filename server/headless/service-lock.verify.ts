import { TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { ApiError } from './contract.ts';
import { claimLibrary } from './service-lock.ts';

const FOLDER = join(TEST_ROOT, 'library', 'headless');
const taken = (error: ApiError) => error.code === 'conflict' && /already uses this library/.test(error.message);

/** Another process that claims the library and keeps it. `says` is "held" or the code of the refusal. */
async function claimElsewhere() {
  const script = `const { claimLibrary } = await import(${JSON.stringify(new URL('./service-lock.ts', import.meta.url).href)});
    try { claimLibrary(); console.log('held'); setInterval(() => {}, 1000); } catch (error) { console.log(error.code); }`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  process.once('exit', () => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  const [said] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(60_000) });
  return { child, exited, says: String(said).trim() };
}

const release = claimLibrary();
assert.equal(statSync(FOLDER).mode & 0o777, 0o700);
assert.throws(claimLibrary, taken);
const refused = await claimElsewhere();
assert.equal(refused.says, 'conflict');
await refused.exited;
release();

const owner = await claimElsewhere();
assert.equal(owner.says, 'held');
assert.throws(claimLibrary, taken);
owner.child.kill('SIGKILL');
await owner.exited;
claimLibrary()();

// Only a taken lock means that there is another service.
rmSync(join(FOLDER, 'service.lock'));
mkdirSync(join(FOLDER, 'service.lock'));
assert.throws(claimLibrary, { code: 'ERR_SQLITE_ERROR' });
rmSync(join(FOLDER, 'service.lock'), { recursive: true });

// The claim holds even if the caller forgets the function that releases it.
claimLibrary();
await tick();
setFlagsFromString('--expose-gc');
runInNewContext('gc')();
await tick();
assert.throws(claimLibrary, taken);

console.log('headless service-lock.verify: ok');
