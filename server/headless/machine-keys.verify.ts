import { OPERATOR_TOKEN } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runtimeProfile } from '../runtime-profile.ts';
import { authenticate } from './auth.ts';
import { ApiError, OPERATOR, SCOPES, type Scope } from './contract.ts';
import { issueMachineKey, listMachineKeys, principalForToken, revokeMachineKey, type MachineKeyRequest } from './machine-keys.ts';

const FOLDER = join(runtimeProfile().authDir, 'machines');
const fileOf = (id: string) => join(FOLDER, `${id}.json`);
const secretOf = (token: string) => token.split('.')[2]!;
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.join(' ')); };
/** The log lines `work` wrote. */
async function logOf(work: () => Promise<unknown>): Promise<string[]> {
  logged.length = 0;
  await work();
  return logged.splice(0);
}

// An unused library has no keys, and asking does not create anything.
assert.deepEqual(await listMachineKeys(), []);
assert.throws(() => statSync(FOLDER), { code: 'ENOENT' });

// A refused request says why and stores nothing.
const valid: MachineKeyRequest = { name: 'Laptop', scopes: ['read', 'edit'] };
for (const [change, message] of [
  [{ name: '' }, /1 to 80 visible/],
  [{ name: '   ' }, /1 to 80 visible/],
  [{ name: '\u3164 \u2800' }, /1 to 80 visible/],
  [{ name: 'x'.repeat(81) }, /1 to 80 visible/],
  [{ name: 'two\nlines' }, /1 to 80 visible/],
  [{ name: 'red\u001b[31m' }, /1 to 80 visible/],
  [{ name: 'reversed\u202e' }, /1 to 80 visible/],
  [{ scopes: [] }, /at least one scope/],
  [{ scopes: ['read', 'admin' as Scope] }, /Unknown scope "admin"/],
  [{ scopes: ['read', 'read'] }, /only once/],
  [{ scopes: ['create'], projectId: 'p1' }, /cannot create projects/],
  [{ expiresAt: Date.now() - 1 }, /already have expired/],
  [{ expiresAt: Number.NaN }, /already have expired/],
] as Array<[Partial<MachineKeyRequest>, RegExp]>) {
  await assert.rejects(
    issueMachineKey({ ...valid, ...change }),
    (error) => error instanceof ApiError && error.code === 'invalid_request' && message.test(error.message),
    JSON.stringify(change),
  );
}
assert.deepEqual(await listMachineKeys(), []);

// A key carries exactly its rights; the file is private and holds a digest, not the secret.
const plain = await issueMachineKey({ name: 'é'.repeat(80), scopes: SCOPES });
chmodSync(FOLDER, 0o775); // As restoring a backup can leave it. Whoever can write here can make keys.
const limited = await issueMachineKey({ name: 'Laptop of Zoë', scopes: ['read'], projectId: 'p1', expiresAt: Date.now() + 60_000 });
assert.match(plain.token, /^occ1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
assert.notEqual(secretOf(plain.token), secretOf(limited.token));
assert.deepEqual(await principalForToken(plain.token), { id: plain.key.id, name: plain.key.name, scopes: SCOPES });
assert.deepEqual(await principalForToken(limited.token), { id: limited.key.id, name: 'Laptop of Zoë', scopes: ['read'], projectId: 'p1' });
const stored = readFileSync(fileOf(limited.key.id), 'utf8');
assert(!stored.includes(secretOf(limited.token)));
assert.equal(JSON.parse(stored).secretSha256, createHash('sha256').update(secretOf(limited.token)).digest('hex'));
if (process.platform !== 'win32') {
  assert.equal(statSync(FOLDER).mode & 0o777, 0o700);
  assert.equal(statSync(fileOf(limited.key.id)).mode & 0o777, 0o600);
}
const listed = await listMachineKeys();
assert.deepEqual(new Set(listed.map((key) => key.id)), new Set([plain.key.id, limited.key.id]));
assert.deepEqual(listed.find((key) => key.id === limited.key.id), limited.key);
assert(!JSON.stringify([listed, plain.key]).includes('Sha256'), 'the digest stays in the file');

// Expiry counts from the exact moment.
{
  const { now } = Date;
  Date.now = () => limited.key.expiresAt! - 1;
  assert(await principalForToken(limited.token));
  Date.now = () => limited.key.expiresAt!;
  assert.equal(await principalForToken(limited.token), null);
  Date.now = now;
}

// Wrong secrets and malformed tokens. A damaged record under the id in the token would
// be logged if it were read, so silence shows that the disk was not touched.
assert.equal(await principalForToken(`occ1.${plain.key.id}.${secretOf(limited.token)}`), null);
{
  const id = '00000000-0000-4000-8000-00000000000a';
  const secret = secretOf(plain.token);
  writeFileSync(fileOf(id), 'not json');
  writeFileSync(fileOf(id.toUpperCase()), 'not json');
  assert.equal((await logOf(() => principalForToken(`occ1.${id}.${secret}`))).length, 1);
  assert.deepEqual(await logOf(async () => {
    for (const token of [
      '', 'occ1', `occ1.${id}`, `occ1.${id}.`, `occ2.${id}.${secret}`, `${id}.${secret}`,
      `occ1.${id}.${secret}\n`, ` occ1.${id}.${secret}`, `occ1.${id}.${secret}.x`, `occ1.${id}.${secret}A`,
      `occ1.${id}.${secret.slice(1)}`, `occ1.${id}.${secret.slice(0, -1)}B`, `occ1.${id}.${secret.slice(0, -1)}=`,
      `occ1.${id.toUpperCase()}.${secret}`, `occ1.../machines/${id}.${secret}`, `occ1.${id}/.${secret}`,
    ]) assert.equal(await principalForToken(token), null, JSON.stringify(token));
  }), []);
}

// A record that is not exactly what issuing writes gives no access, is logged once with
// the key id, and does not hide the other keys.
{
  const { key, token } = await issueMachineKey({ name: 'Tampered', scopes: ['read'], projectId: 'p1' });
  const original = readFileSync(fileOf(key.id), 'utf8');
  const record = JSON.parse(original) as Record<string, unknown>;
  const others = (await listMachineKeys()).filter((other) => other.id !== key.id);
  const changed = (change: Record<string, unknown>) => JSON.stringify({ ...record, ...change });
  for (const text of [
    '', 'null', '[]', original.slice(0, -10),
    changed({ scopes: ['read', 'admin'] }), changed({ scopes: [] }), changed({ scopes: 'read' }), changed({ scopes: undefined }),
    changed({ scopes: ['read', 'create'] }), changed({ projectId: null }), changed({ projectId: '../p2' }),
    changed({ expiresAt: 'never' }), changed({ expiresAt: null }), changed({ revokedAt: false }),
    changed({ secretSha256: '' }), changed({ secretSha256: undefined }), changed({ name: 7 }),
    changed({ onlyFromAddress: '10.0.0.1' }),
  ]) {
    writeFileSync(fileOf(key.id), text);
    const lines = await logOf(async () => assert.equal(await principalForToken(token), null, text));
    assert.equal(lines.length, 1, text);
    assert(lines[0]!.includes(key.id));
    assert(!lines[0]!.includes(secretOf(token)));
    assert.deepEqual((await listMachineKeys()).filter((other) => other.id !== key.id), others);
    await assert.rejects(revokeMachineKey(key.id), /damaged/, 'a revocation that wrote nothing must not look like one');
  }
  writeFileSync(fileOf(key.id), original);
  assert(await principalForToken(token));

  // A folder instead of a file stands for any read error.
  renameSync(fileOf(key.id), `${fileOf(key.id)}.kept`);
  mkdirSync(fileOf(key.id));
  assert.match((await logOf(async () => assert.equal(await principalForToken(token), null)))[0]!, /cannot be read \(EISDIR\)/);
}

// A record copied under another id opens nothing, with either secret.
{
  const weak = await issueMachineKey({ name: 'Weak', scopes: ['read'] });
  copyFileSync(fileOf(plain.key.id), fileOf(weak.key.id));
  assert.equal(await principalForToken(weak.token), null);
  assert.equal(await principalForToken(`occ1.${weak.key.id}.${secretOf(plain.token)}`), null);
  assert(await principalForToken(plain.token));
}

// Only `Authorization: Bearer` counts, and the operator's token has every scope.
const sent = (headers: IncomingMessage['headers']) => authenticate({ headers } as IncomingMessage);
assert.equal(await sent({ authorization: `Bearer ${OPERATOR_TOKEN}` }), OPERATOR);
assert.equal((await sent({ authorization: `Bearer ${plain.token}` }))?.id, plain.key.id);
for (const headers of [
  {},
  { authorization: '' },
  { authorization: 'Bearer ' },
  { authorization: plain.token },
  { authorization: OPERATOR_TOKEN },
  { authorization: `Basic ${plain.token}` },
  { authorization: `Bearer ${OPERATOR_TOKEN}x` },
  { authorization: `Bearer  ${plain.token}` },
  { cookie: `token=${plain.token}` },
  { 'x-api-key': plain.token },
]) assert.equal(await sent(headers), null);

// A second process revokes the key while this one keeps authenticating.
{
  assert.equal(await revokeMachineKey('00000000-0000-4000-8000-00000000000b'), null);
  writeFileSync(join(FOLDER, '../other.json'), '{}');
  assert.equal(await revokeMachineKey('../other'), null);
  const script = `const { revokeMachineKey } = await import(${JSON.stringify(new URL('./machine-keys.ts', import.meta.url).href)});
    await revokeMachineKey(${JSON.stringify(plain.key.id)});`;
  const revoking = { done: false };
  const child = promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { timeout: 30_000 })
    .finally(() => { revoking.done = true; });
  let accepted = 0;
  while (!revoking.done) {
    if (await sent({ authorization: `Bearer ${plain.token}` })) accepted += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await child;
  assert(accepted > 0, 'the key worked until it was revoked');
  assert.equal(await sent({ authorization: `Bearer ${plain.token}` }), null);

  const revoked = (await listMachineKeys()).find((key) => key.id === plain.key.id)!;
  assert.deepEqual(revoked, { ...plain.key, revokedAt: revoked.revokedAt });
  assert(revoked.revokedAt! >= revoked.createdAt);
  assert.deepEqual(await revokeMachineKey(plain.key.id), revoked, 'revoking again keeps the first time');
  assert(await principalForToken(limited.token), 'other keys keep working');
}
assert(!readdirSync(FOLDER).some((name) => name.endsWith('.tmp')));
console.log('headless machine-keys.verify: ok');
