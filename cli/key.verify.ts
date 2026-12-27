// `occ key` through the real CLI in child processes: what lands on stdout and stderr,
// which keys come out of it, and which command lines are refused without making one.
import { createTestProject, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { SCOPES } from '../server/headless/contract.ts';
import { issueMachineKey, principalForToken, type MachineKey } from '../server/headless/machine-keys.ts';
import { runtimeProfile } from '../server/runtime-profile.ts';
import { parseCommandLine } from './args.ts';
import { runKeyCommand } from './commands/key.ts';
import { CliError, EXIT_USAGE } from './errors.ts';

const MAIN = join(import.meta.dirname, 'main.ts');
const FOLDER = join(runtimeProfile().authDir, 'machines');
assert(FOLDER.startsWith(TEST_ROOT));

interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function occ(...args: string[]): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', MAIN, ...args], { timeout: 60_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') reject(error);
      else resolve({ status: Number(error?.code ?? 0), stdout, stderr });
    });
  });
}

async function occOk(...args: string[]): Promise<Outcome> {
  const outcome = await occ(...args);
  assert.equal(outcome.status, 0, outcome.stderr);
  return outcome;
}

async function occJson<T>(...args: string[]): Promise<T> {
  return JSON.parse((await occOk(...args, '--json')).stdout) as T;
}

/** A refusal, checked without starting a process. */
async function refused(args: readonly string[], message: RegExp): Promise<void> {
  await assert.rejects(runKeyCommand(parseCommandLine(args), false), (error) => {
    assert(error instanceof CliError, String(error));
    assert.equal(error.exitCode, EXIT_USAGE);
    assert.match(error.message, message);
    return true;
  });
}

type Issued = { readonly key: MachineKey; readonly token: string };
type Listed = MachineKey & { readonly state: string };

const project = await createTestProject('Summer cut');
await createTestProject('Another cut');

// Libraries that this user cannot use: a file in place of a folder, or the other way
// round, has the same effect as missing permissions, also for root.
const UNUSABLE = /^The library cannot be read or written \([^)]+\)\. .*user who owns it\.\n$/;
const BLOCKED = join(TEST_ROOT, 'blocked-library');
const blockedFolder = join(BLOCKED, relative(runtimeProfile().rootDir, FOLDER));
mkdirSync(dirname(blockedFolder), { recursive: true });
writeFileSync(blockedFolder, '');
const BROKEN = join(TEST_ROOT, 'broken-library');
mkdirSync(join(BROKEN, 'project-store-v1.sqlite3'), { recursive: true });

// Refused command lines leave no key behind. One of each kind goes through the real
// CLI; the rest run here, because every start of the CLI loads the whole editor.
const [empty] = await Promise.all([occOk('key', 'list'), ...([
  [['create', 'cutter'], 2, /--scopes is required.*read.*export/],
  [['create', 'cutter', '--scopes', 'read', '--project', 'Winter cut'], 1, /No project matches/],
  [['create', 'cutter', '--scopes', 'read', '--project', 'Summer cut', '--data-dir', BROKEN], 1, UNUSABLE],
  [['create', 'cutter', '--scopes', 'read', '--data-dir', BLOCKED], 1, UNUSABLE],
  [['list', '--data-dir', BLOCKED], 1, UNUSABLE],
] as const).map(async ([args, status, message]) => {
  const outcome = await occ('key', ...args);
  assert.equal(outcome.status, status, outcome.stderr);
  assert.match(outcome.stderr, message);
  assert.doesNotMatch(outcome.stderr, /unexpected failure|\n\s+at /);
  assert.equal(outcome.stdout, '');
})]);
assert.match(empty.stdout, /^No keys yet\./);
for (const [args, message] of [
  [[], /create \| list \| revoke/],
  [['remove'], /unknown key subcommand/],
  [['list', 'cutter'], /too many arguments/],
  [['create', '--scopes', 'read'], /missing key name/],
  [['create', 'cutter', '--scopes', 'read,write'], /Unknown scope "write"/],
  [['create', 'cutter', '--scopes', 'read,', 'edit'], /too many arguments/],
  [['create', 'cutter', '--scopes', 'read', '--expires-in', '30'], /90m, 12h or 30d/],
  [['create', 'cutter', '--scopes', 'read', '--expires-in', '0d'], /90m, 12h or 30d/],
  [['create', 'cutter', '--scopes', 'read', '--expires', '30d'], /unknown flag --expires/],
  [['create', 'cutter', '--scopes', 'read,create', '--project', project.id], /cannot create projects/],
  [['create', 'cutter', '--scopes', 'read,operate', '--project', project.id], /about all projects/],
  [['create', 'cutter', '--scopes', 'read', '--project'], /--project needs a value/],
] as const) await refused(args, message);

// For a person: only the token on stdout, everything else on stderr.
const before = Date.now();
const [plain, limited, everything] = await Promise.all([
  occOk('key', 'create', 'cutting desk', '--scopes', 'read, edit', '--expires-in', '12h'),
  occJson<Issued>('key', 'create', 'reviewer', '--scopes', 'all', '--project', 'Summer cut'),
  occJson<Issued>('key', 'create', 'admin', '--scopes', 'all'),
]);
const after = Date.now();
assert.match(plain.stdout, /^occ1\.\S+\n$/);
const token = plain.stdout.trim();
const cutter = await principalForToken(token);
assert(cutter);
assert.deepEqual(cutter, { id: cutter.id, name: 'cutting desk', scopes: ['read', 'edit'] });
for (const shown of [
  cutter.id, 'cutting desk', 'read, edit', 'all projects', 'shown only now', `occ key revoke ${cutter.id}`,
]) assert(plain.stderr.includes(shown), `missing on stderr: ${shown}`);
assert(!plain.stderr.includes(token.split('.')[2]!), 'the secret stays off stderr');

// For a program: the key and its token, with the project's id instead of its name.
assert.deepEqual(await principalForToken(limited.token), {
  id: limited.key.id,
  name: 'reviewer',
  scopes: SCOPES.filter((scope) => scope !== 'create' && scope !== 'operate'),
  projectId: project.id,
});
assert.deepEqual((await principalForToken(everything.token))?.scopes, SCOPES.filter((scope) => scope !== 'operate'), 'that one has to be named');
assert.equal(limited.key.expiresAt, undefined);

// An expired key, written the way time would leave it.
{
  const path = join(FOLDER, `${everything.key.id}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), expiresAt: Date.now() - 1 }));
}

// One that a person made in the web editor. It never works at the address for SSH.
const { key: own, token: ownToken } = await issueMachineKey({
  name: 'my laptop', scopes: ['read'], expiresAt: Date.now() + 60_000, account: { userId: 'id-ben', passwordSha256: 'a'.repeat(64) },
});
assert.equal(await principalForToken(ownToken), null);

// A damaged record is reported and does not hide the other keys.
const damagedId = randomUUID();
writeFileSync(join(FOLDER, `${damagedId}.json`), '{');

const revoked = await occOk('key', 'revoke', limited.key.id);
assert(revoked.stdout.includes(limited.key.id));
assert.equal(await principalForToken(limited.token), null);

const [list, table, again, unknown] = await Promise.all([
  occOk('key', 'list', '--json'),
  occOk('key', 'list'),
  occJson<{ key: MachineKey }>('key', 'revoke', limited.key.id),
  occ('key', 'revoke', token, '--json'),
]);
const listed = JSON.parse(list.stdout) as Listed[];
assert.equal(listed.length, 4);
assert(list.stderr.includes(damagedId));
const byId = new Map(listed.map((key) => [key.id, key]));
assert.deepEqual(
  [cutter.id, limited.key.id, everything.key.id].map((id) => byId.get(id)?.state),
  ['active', 'revoked', 'expired'],
);
const expiresAt = byId.get(cutter.id)!.expiresAt!;
const TWELVE_HOURS = 12 * 60 * 60 * 1000;
assert(expiresAt >= before + TWELVE_HOURS && expiresAt <= after + TWELVE_HOURS);
const row = table.stdout.split('\n').find((text) => text.startsWith(limited.key.id));
assert(row?.includes('reviewer') && row.includes(project.id) && row.endsWith('revoked'), table.stdout);
assert.match(table.stdout, new RegExp(`^${own.id} +my laptop +web `, 'm'));
assert.match(row!, / reviewer +ssh /);
for (const { token: secret } of [limited, everything, { token }]) {
  assert(!`${table.stdout}${JSON.stringify(listed)}`.includes(secret.split('.')[2]!));
}
assert.doesNotMatch(JSON.stringify(listed), /sha256/i);
assert.equal(again.key.revokedAt, byId.get(limited.key.id)!.revokedAt, 'revoking again keeps the first time');

// Someone pastes the token instead of the id: it is refused and not repeated.
assert.equal(unknown.status, 1);
assert.equal(JSON.parse(unknown.stderr).error.code, 'not_found');
assert(!unknown.stderr.includes(token));
await refused(['revoke', cutter.id, everything.key.id], /one key at a time/);
assert(await principalForToken(token), 'a refused revoke changes nothing');

assert.equal(readdirSync(FOLDER).length, 5, 'four keys and the damaged record');
console.log('cli key.verify: ok');
