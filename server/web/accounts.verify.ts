// The accounts of the web editor: passwords, sessions, links that work once, roles, and that what
// another process takes away ends at once.
import { refused, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { promisify } from 'node:util';
import { accountsPath, INVITATION_MS, openAccounts, SESSION_MS } from './accounts.ts';
import { hashPassword, verifyPassword } from './passwords.ts';

const DAY = 86_400_000;
const PASSWORD = 'correct horse battery';
const PROJECT = 'project-a';

assert(accountsPath().startsWith(TEST_ROOT));
const accounts = openAccounts();
assert.equal(statSync(accountsPath()).mode & 0o777, 0o600, 'only its owner may read the database');
const later = async <T>(milliseconds: number, work: () => T | Promise<T>): Promise<T> => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + milliseconds });
  try {
    return await work();
  } finally {
    mock.timers.reset();
  }
};
const rejected = (work: () => unknown, code: Parameters<typeof refused>[1], message?: RegExp) => refused((async () => work())(), code, message);

// ── Passwords ──
{
  const [first, second] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
  assert.match(first, /^scrypt\$32768\$8\$3\$[\w-]{22}\$[\w-]{43}$/);
  assert.notEqual(first, second, 'each has its own salt');
  assert.deepEqual(await Promise.all([PASSWORD, 'correct horse batterx', ''].map((text) => verifyPassword(text, first))), [true, false, false]);
  assert.equal(await verifyPassword('', null), false);
  assert.equal(await verifyPassword('Cafe\u0301 im Regen', await hashPassword('Caf\u00e9 im Regen')), true, 'written with another keyboard');
  // Strangers who guess cannot queue work without end.
  const crowd = await Promise.allSettled(Array.from({ length: 30 }, () => verifyPassword('x', first)));
  const full = crowd.filter((result) => result.status === 'rejected');
  assert(full.length > 0 && full.length < 30);
  assert(full.every(({ reason }) => reason.code === 'unavailable'));
}

// ── Adding people ──
await rejected(() => accounts.addUser({ login: 'ben', isAdmin: false }), 'invalid_request', /--admin/);
const invitation = accounts.addUser({ login: ' Ana ', name: 'Ana Lima', isAdmin: true });
const ana = invitation.user;
assert.deepEqual(ana, { id: ana.id, login: 'ana', name: 'Ana Lima', isAdmin: true });
await rejected(() => accounts.addUser({ login: 'ANA', isAdmin: false }), 'conflict', /occ user reset ana/);
for (const login of ['', 'a b', '-x', 'a#b', 'ä', 'a'.repeat(65)]) await rejected(() => accounts.addUser({ login, isAdmin: false }), 'invalid_request');
await rejected(() => accounts.addUser({ login: 'eve', name: 'E\nve', isAdmin: false }), 'invalid_request');

// ── A link works once, and not forever ──
assert.equal(await accounts.logIn('ana', ''), null, 'nobody logs in before choosing a password');
assert.deepEqual(accounts.invitedUser(invitation.code), ana);
assert.equal(accounts.invitedUser(`${invitation.code}x`), null);
await later(INVITATION_MS + 1, async () => {
  assert.equal(accounts.invitedUser(invitation.code), null);
  assert.equal(await accounts.acceptInvitation(invitation.code, PASSWORD), null);
  assert.equal(accounts.listUsers()[0]?.state, 'invitation expired');
});
const both = await Promise.all([accounts.acceptInvitation(invitation.code, PASSWORD), accounts.acceptInvitation(invitation.code, 'somebody faster')]);
assert.equal(both.filter((token) => token !== null).length, 1, 'only one of two at the same moment');
const winner = both[0] === null ? 'somebody faster' : PASSWORD;
assert.equal(await accounts.acceptInvitation(invitation.code, 'a third password'), null);

// ── Sessions ──
const token = await accounts.logIn('Ana', winner);
assert(token);
const session = accounts.sessionFor(token);
assert.deepEqual(session?.user, ana);
assert.equal(await accounts.logIn('ana', 'a wrong password'), null);
assert.equal(await accounts.logIn('nobody', winner), null);
assert.equal(accounts.sessionFor(''), null);
assert.equal(accounts.sessionFor(session!.id), null, 'the id is no secret and opens nothing');
await later(15 * DAY, () => assert.equal(accounts.sessionFor(token), null, 'nobody used it for two weeks'));
// Used every ten days it lasts, but not for ever.
await later(10 * DAY, () => assert(accounts.sessionFor(token)));
await later(20 * DAY, () => assert(accounts.sessionFor(token)));
await later(29 * DAY, () => assert(accounts.sessionFor(token)));
await later(SESSION_MS + 1, () => assert.equal(accounts.sessionFor(token), null));

const second = await accounts.logIn('ana', winner);
assert(second && second !== token);
accounts.logOut(second);
assert.equal(accounts.sessionFor(second), null);
assert(accounts.sessionFor(token), 'the other device stays logged in');

// ── Roles ──
const benInvitation = accounts.addUser({ login: 'ben', isAdmin: false });
const ben = benInvitation.user;
assert.equal(ben.name, 'ben');
const benToken = await accounts.acceptInvitation(benInvitation.code, PASSWORD);
assert(benToken);
assert.equal(accounts.roleIn(ana, PROJECT), 'owner', 'an admin has every project');
assert.equal(accounts.roleIn(ben, PROJECT), null);
accounts.grant('ben', PROJECT, 'viewer');
assert.equal(accounts.roleIn(ben, PROJECT), 'viewer');
accounts.grantCreated(ben.id, PROJECT);
assert.equal(accounts.roleIn(ben, PROJECT), 'viewer', 'nobody raises their own role');
accounts.grant('ben', PROJECT, 'editor');
accounts.grantCreated(ben.id, 'project-b');
assert.equal(accounts.roleIn(ben, 'project-b'), 'owner');
assert.deepEqual([...accounts.projectsOf(ben)].sort(), [PROJECT, 'project-b']);
await rejected(() => accounts.grant('ana', PROJECT, 'viewer'), 'invalid_request', /admin/);
await rejected(() => accounts.grant('nobody', PROJECT, 'viewer'), 'not_found', /occ user list/);
accounts.forgetProject('project-b');
assert.deepEqual([...accounts.projectsOf(ben)], [PROJECT]);
assert.equal(accounts.revoke('ben', 'project-b'), false);

// ── Another process takes rights away while this one gives some, and nothing is lost ──
{
  const other = (code: string) => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    const { openAccounts } = await import(${JSON.stringify(join(import.meta.dirname, 'accounts.ts'))});
    const accounts = openAccounts(${JSON.stringify(accountsPath())});
    ${code}
    accounts.close();`], { timeout: 60_000 });
  let isRunning = true;
  const work = other(`
    for (let index = 0; index < 200; index += 1) accounts.grant('ben', 'theirs-' + index, 'editor');
    accounts.revoke('ben', '${PROJECT}');
    accounts.revokeSessions('ben');`).finally(() => { isRunning = false; });
  let count = 0;
  while (isRunning) {
    accounts.grantCreated(ben.id, `ours-${count}`);
    count += 1;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await work;
  assert.equal(accounts.roleIn(ben, PROJECT), null);
  assert.equal(accounts.sessionFor(benToken), null);
  assert.equal(accounts.projectsOf(ben).size, 200 + count);
}

// ── Disabled, enabled, reset ──
{
  const open = await accounts.logIn('ben', PASSWORD);
  assert(open);
  const checking = accounts.logIn('ben', PASSWORD);
  accounts.disableUser('ben');
  assert.equal(await checking, null, 'disabled while the password was checked');
  assert.equal(accounts.sessionFor(open), null);
  assert.equal(accounts.roleIn(ben, 'ours-0'), null, 'also for a request that is running');
  assert.equal(accounts.projectsOf(ben).size, 0);
  assert.equal(await accounts.logIn('ben', PASSWORD), null);
  await rejected(() => accounts.resetPassword('ben'), 'conflict', /occ user enable ben/);
  accounts.enableUser('ben');
  assert.equal(accounts.sessionFor(open), null, 'old sessions stay closed');
  assert.equal(accounts.roleIn(ben, 'ours-0'), 'owner');

  const again = await accounts.logIn('ben', PASSWORD);
  assert(again);
  const [first, link] = [accounts.resetPassword('ben'), accounts.resetPassword('ben')];
  assert.equal(accounts.sessionFor(again), null);
  assert.equal(await accounts.logIn('ben', PASSWORD), null, 'the lost password no longer opens anything');
  assert.equal(accounts.invitedUser(first.code), null, 'only the newest link works');
  assert.equal(accounts.listUsers().find(({ login }) => login === 'ben')?.state, 'invited');
  accounts.disableUser('ben');
  accounts.enableUser('ben');
  assert.equal(accounts.invitedUser(link.code), null, 'nor does a link from before the account was disabled');
  assert(await accounts.acceptInvitation(accounts.resetPassword('ben').code, 'a new password'));
  assert(await accounts.logIn('ben', 'a new password'));
}
const [listedAna, listedBen] = accounts.listUsers();
assert.deepEqual([listedAna?.state, listedAna?.sessions, listedBen?.state, listedBen?.sessions], ['active', 2, 'active', 2]);

// ── What is on the disk opens nothing ──
const files = ['', '-wal'].map((suffix) => readFileSync(accountsPath() + suffix, 'latin1')).join('');
for (const secret of [token, benToken, invitation.code, PASSWORD, winner]) assert(!files.includes(secret));

accounts.close();
{
  const db = new DatabaseSync(accountsPath());
  db.exec('PRAGMA user_version = 2');
  db.close();
  await rejected(() => openAccounts(), 'conflict', /newer version/);
}
console.log('accounts.verify: ok');
