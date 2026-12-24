// Mistakes and broken surroundings: which project a reference means, where --data-dir
// points, and what the real CLI does when a file or one of its outputs fails.
import { createTestProject, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { CliError, EXIT_FAILURE, EXIT_USAGE, UsageError } from './errors.ts';
import { applyGlobalOptions, CLI_DATA_DIR_ENV } from './profile.ts';
import { resolveProject } from './store.ts';

const COMMAND = ['--import', 'tsx', join(import.meta.dirname, 'main.ts')];

async function refusal(reference: string): Promise<CliError> {
  const error = await resolveProject(reference).then(({ name }) => assert.fail(`"${reference}" gave ${name}`), (reason) => reason);
  assert(error instanceof CliError, String(error));
  return error;
}

// A reference means one project or none.
const first = await createTestProject('Summer cut');
const prefix = first.id.slice(0, 8);
assert.equal((await resolveProject(prefix)).id, first.id);
const namedLikePrefix = await createTestProject(prefix);
const namedLikeId = await createTestProject(first.id);
const twin = await createTestProject('Twin');
assert.equal((await resolveProject('Twin')).id, twin.id);
const newest = await createTestProject('Twin');

assert.equal((await resolveProject()).id, newest.id);
assert.equal((await resolveProject(first.id)).id, first.id, 'an exact id wins over a name');
assert.equal((await resolveProject(namedLikeId.id.slice(0, 8))).id, namedLikeId.id);
for (const blank of ['', '  ']) assert.equal((await refusal(blank)).exitCode, EXIT_USAGE);
for (const [reference, ...ids] of [[prefix, first.id, namedLikePrefix.id], ['Twin', twin.id, newest.id]]) {
  const { message, exitCode } = await refusal(reference);
  assert.equal(exitCode, EXIT_FAILURE);
  assert.match(message, /ambiguous/);
  for (const id of ids) assert(message.includes(`${id}  `), message);
}
assert.match((await refusal('Winter cut')).message, /^No project matches "Winter cut"/);

// A relative --data-dir belongs to the folder in which the command was typed.
const library = process.env[CLI_DATA_DIR_ENV];
for (const [given, used] of [['some/library', resolve('some/library')], ['~/library', '~/library']]) {
  applyGlobalOptions({ dataDir: given });
  assert.equal(process.env[CLI_DATA_DIR_ENV], used);
}
process.env[CLI_DATA_DIR_ENV] = library;
assert.throws(() => applyGlobalOptions({ dataDir: ' ' }), UsageError);
assert.equal(process.env[CLI_DATA_DIR_ENV], library);

async function missingFile(): Promise<void> {
  const child = spawn(process.execPath, [...COMMAND, 'edit', '--ops', '@missing.json'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const [stderr, [status]] = await Promise.all([text(child.stderr), once(child, 'close')]);
  assert.match(stderr, /^ENOENT: [^\n]*missing\.json'\n$/);
  assert.equal(status, EXIT_FAILURE);
}

/** Without the reader of stderr, the command still ends with its own exit code. */
async function closedStderr(): Promise<void> {
  const child = execFile(process.execPath, [...COMMAND, 'remote']);
  child.stderr!.destroy();
  const [status] = await once(child, 'close');
  assert.equal(status, EXIT_USAGE);
}

/** `limit` is a command that runs the CLI with less space for its output. */
async function fullDisk(path: string, limit: readonly string[] = []): Promise<void> {
  const output = openSync(path, 'w');
  const [command, ...args] = [...limit, process.execPath, ...COMMAND, '--help'];
  const child = spawn(command!, args, {
    stdio: ['ignore', output, 'pipe'],
    // The limit must not cut off files in the cache that other runs share.
    env: { ...process.env, TSX_DISABLE_CACHE: '1' },
  });
  closeSync(output);
  const [stderr, [status]] = await Promise.all([text(child.stderr!), once(child, 'close')]);
  assert.match(stderr, /^Cannot write the output \((ENOSPC|EFBIG): [^\n]*\)\.\n$/);
  assert.equal(status, EXIT_FAILURE);
}

const outcomes = await Promise.allSettled([
  missingFile(),
  closedStderr(),
  ...(existsSync('/dev/full') ? [
    fullDisk('/dev/full'),
    // Room for the beginning of the text only.
    fullDisk(join(TEST_ROOT, 'help.txt'), ['sh', '-c', 'trap "" XFSZ; ulimit -f 1; exec "$@"', 'sh']),
  ] : []),
]);
assert.deepEqual(outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : [])), []);
console.log('cli errors.verify: ok');
