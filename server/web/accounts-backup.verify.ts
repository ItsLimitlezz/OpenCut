// Accounts in a backup: a new server gets the people back, but nothing that lets anybody in by itself,
// and a library that has people keeps them.
import { createTestProject, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBackup } from '../backup/create.ts';
import { occ } from '../backup/test-occ.ts';
import { openAccounts } from './accounts.ts';

const PASSWORD = 'correct horse battery';
const project = await createTestProject('Summer cut');
const accounts = openAccounts();
await accounts.acceptInvitation(accounts.addUser({ login: 'ana', isAdmin: true }).code, PASSWORD);
const { code, user } = accounts.addUser({ login: 'ben', isAdmin: false });
accounts.grant('ben', project.id, 'editor');
const token = await accounts.logIn('ana', PASSWORD);
assert(token);

const backups = join(TEST_ROOT, 'backups');
await createBackup({ to: backups, withOriginals: false });

const library = join(TEST_ROOT, 'new-server');
const path = join(library, 'project-store-auth-v1', 'accounts.sqlite');
// The service has run there already, as after the installer, and nobody has an account yet.
openAccounts(path).close();
const restore = () => occ(['backup', 'restore', '--from', backups, '--replace'], { env: { OPENCHATCUT_DATA_DIR: library } });
assert.equal((await restore()).status, 0);
assert.equal(statSync(path).mode & 0o777, 0o600);
const restored = openAccounts(path);
assert.equal(restored.roleIn(user, project.id), 'editor');
assert.equal(restored.sessionFor(token), null);
assert.equal(restored.invitedUser(code), null);
assert(await restored.logIn('ana', PASSWORD));

restored.disableUser('ben');
restored.close();
assert.equal((await restore()).status, 0);
const kept = openAccounts(path);
assert.equal(kept.listUsers().find(({ login }) => login === 'ben')?.state, 'disabled', 'a restore does not let back in who was locked out');
kept.close();

writeFileSync(path, 'damaged');
assert.equal((await restore()).status, 0);
assert.equal(readFileSync(path, 'utf8'), 'damaged', 'a restore does not replace accounts that it cannot read');
accounts.close();
console.log('accounts-backup.verify: ok');
