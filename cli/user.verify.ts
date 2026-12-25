// `occ user` through the real CLI: the link lands alone on stdout and lets the person in, and each
// command does what it says. Refused command lines run in this process, because a start takes long.
import { createTestProject, TEST_ROOT } from '../server/headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { accountsPath, openAccounts, type Account } from '../server/web/accounts.ts';
import { parseCommandLine } from './args.ts';
import { runUserCommand } from './commands/user.ts';
import { CliError, EXIT_FAILURE, EXIT_USAGE } from './errors.ts';

assert(accountsPath().startsWith(TEST_ROOT));
const ORIGIN = 'https://edit.example';
const PASSWORD = 'correct horse battery';

interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}
function occ(...args: string[]): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, OPENCHATCUT_WEB_ORIGIN: ORIGIN };
    execFile(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'main.ts'), 'user', ...args], { env, timeout: 100_000 }, (error, stdout, stderr) => {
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
async function refused(args: readonly string[], message: RegExp, exitCode = EXIT_USAGE): Promise<void> {
  await assert.rejects(runUserCommand(parseCommandLine(args), false), (error) => {
    assert(error instanceof CliError, String(error));
    assert.equal(error.exitCode, exitCode, error.message);
    assert.match(error.message, message);
    return true;
  });
}
const silently = async (...args: string[]) => {
  const { write } = process.stdout;
  let printed = '';
  process.stdout.write = ((text: string) => { printed += text; return true; }) as typeof write;
  try {
    await runUserCommand(parseCommandLine(args), false);
  } finally {
    process.stdout.write = write;
  }
  return printed;
};

const project = await createTestProject('Summer cut');
const other = await createTestProject('Winter cut');

for (const [args, message] of [
  [[], /add \| list \| disable/],
  [['remove', 'ana'], /unknown user subcommand/],
  [['toString'], /unknown user subcommand/],
  [['add', '--admin'], /missing login/],
  [['add', 'ana', '--admin'], /--web-origin/],
  [['add', 'ana', '--web-origin', 'edit.example', '--admin'], /https:\/\/edit\.example/],
  [['add', 'ana', '--web-origin', `${ORIGIN}/editor`, '--admin'], /https:\/\/edit\.example/],
  [['add', 'ana', 'lima', '--web-origin', ORIGIN, '--admin'], /too many arguments/],
  [['add', 'ana', '--web-origin', ORIGIN], /--admin/],
  [['add', 'ana', '--web-origin', ORIGIN, '--password', 'x'], /unknown flag --password/],
  [['grant', 'ana', 'Summer cut'], /--role is required: owner, editor, viewer|--role is required: viewer, editor, owner/],
  [['grant', 'ana', 'Summer cut', '--role', 'admin'], /--role is required/],
  [['sessions', 'ana'], /revoke/],
] as const) await refused(args, message);
assert.match(await silently('list'), /^Nobody yet\./);

const added = await occOk('add', 'Ana', '--name', 'Ana Lima', '--admin');
const [, code = ''] = /^https:\/\/edit\.example\/invite#ana\.([\w-]{43})\n$/.exec(added.stdout) ?? [];
assert(code, 'only the link on stdout');
assert(!added.stderr.includes(code));
assert.match(added.stderr, /Ana Lima[^]*works once[^]*occ user reset ana/);

const accounts = openAccounts();
assert.equal(accounts.invitedUser(code)?.isAdmin, true);
const { link } = JSON.parse((await occOk('add', 'ben', '--json', '--web-origin', 'http://localhost:5200')).stdout) as { link: string };
assert.match(link, /^http:\/\/localhost:5200\/invite#ben\./);
const token = await accounts.acceptInvitation(link.split('.').at(-1)!, PASSWORD);
assert(token);
const ben = accounts.sessionFor(token)!.user;

assert.match((await occOk('grant', 'ben', 'Summer cut', '--role', 'editor')).stdout, /ben is now editor of Summer cut/);
assert.equal(accounts.roleIn(ben, project.id), 'editor');
await refused(['grant', 'ben', 'Autumn cut', '--role', 'editor'], /No project matches/, EXIT_FAILURE);
await refused(['grant', 'eve', 'Summer cut', '--role', 'editor'], /Nobody has the login/, EXIT_FAILURE);
await refused(['revoke', 'ben', other.id], /was not given that project/, EXIT_FAILURE);
const [table, listed] = await Promise.all([silently('list'), occOk('list', '--json')]);
assert.match(table, /ana +Ana Lima +invited +0 +all \(admin\)\n/);
assert.match(table, /ben +ben +active +1 +Summer cut \(editor\)\n/);
const users = JSON.parse(listed.stdout) as Account[];
assert.deepEqual(users.map(({ login }) => login), ['ana', 'ben']);
assert.deepEqual(users[1]?.projects, [{ projectId: project.id, role: 'editor' }]);
assert.doesNotMatch(listed.stdout, /password|sha256|scrypt/);

await silently('revoke', 'ben', 'Summer cut');
assert.equal(accounts.roleIn(ben, project.id), null);
// A project that is gone can still be taken away.
accounts.grantCreated(ben.id, 'gone');
await silently('revoke', 'ben', 'gone');
assert.equal(accounts.projectsOf(ben).size, 0);

assert.match(await silently('sessions', 'revoke', 'ben'), /on 1 device\n/);
assert.equal(accounts.sessionFor(token), null);
await silently('disable', 'ben');
assert.equal(await accounts.logIn('ben', PASSWORD), null);
await silently('enable', 'ben');
assert(await accounts.logIn('ben', PASSWORD));
await silently('reset', 'ben', '--web-origin', ORIGIN).then((text) => assert(accounts.invitedUser(text.trim().split('.').at(-1)!)));
assert.equal(await accounts.logIn('ben', PASSWORD), null);
accounts.close();
console.log('cli user.verify: ok');
