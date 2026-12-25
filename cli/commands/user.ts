// `occ user ...` — the people who may use the web editor. Only a terminal on the server can add
// them or change what they may do: a script in a project they share could otherwise do it for them.
import { ApiError } from '../../server/headless/contract.ts';
import { type Account, type AccountStore, type Invitation, openAccounts } from '../../server/web/accounts.ts';
import { ROLE_SCOPES, type ProjectRole } from '../../server/web/contract.ts';
import { flagBoolean, flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { UsageError } from '../errors.ts';
import { formatTimestamp, printJson, renderTable, writeStderr, writeStdout } from '../output.ts';
import { listProjects, resolveProject } from '../store.ts';
import { rejectExtraArguments, requirePositional, subLine, withApiErrors } from './common.ts';

const FLAGS = ['json', 'data-dir'];
const ROLES = Object.keys(ROLE_SCOPES) as ProjectRole[];

type Command = (accounts: AccountStore, line: CommandLine, json: boolean) => void | Promise<void>;

const COMMANDS: Readonly<Record<string, { readonly flags?: readonly string[]; readonly run: Command }>> = {
  add: { flags: ['name', 'admin', 'web-origin'], run: addCommand },
  list: { run: listCommand },
  disable: { run: disableCommand },
  enable: { run: enableCommand },
  reset: { flags: ['web-origin'], run: resetCommand },
  grant: { flags: ['role'], run: grantCommand },
  revoke: { run: revokeCommand },
  sessions: { run: sessionsCommand },
};

/** `line.positionals` starts after `user`: add, list, disable, … */
export async function runUserCommand(line: CommandLine, json: boolean): Promise<void> {
  const [subcommand, ...rest] = line.positionals;
  const choices = Object.keys(COMMANDS).join(' | ');
  if (subcommand === undefined) throw new UsageError(`user needs a subcommand: ${choices}`);
  const command = Object.hasOwn(COMMANDS, subcommand) ? COMMANDS[subcommand]! : undefined;
  if (!command) throw new UsageError(`unknown user subcommand "${subcommand}": ${choices}`);
  rejectUnknownFlags(line, [...FLAGS, ...command.flags ?? []]);
  return withApiErrors(async () => {
    const accounts = openAccounts();
    try {
      await command.run(accounts, subLine(line, rest), json);
    } finally {
      accounts.close();
    }
  });
}

/** Where people open the editor. The container has it in its environment. */
function webOrigin(line: CommandLine): string {
  const given = flagText(line, 'web-origin') ?? process.env.OPENCHATCUT_WEB_ORIGIN?.trim();
  if (!given) {
    throw new UsageError('Where is the editor? Add the address that `occ serve --web-origin` has, such as --web-origin https://edit.example, or set OPENCHATCUT_WEB_ORIGIN.');
  }
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
    throw new UsageError(`Expected an address such as https://edit.example for --web-origin, got "${given}"`);
  }
  return url.origin;
}

function loginOf(line: CommandLine): string {
  const login = requirePositional(line, 0, 'login');
  rejectExtraArguments(line, 1, 'name one login, and put a name with spaces in quotes');
  return login;
}

function printInvitation({ user, code, expiresAt }: Invitation, origin: string, json: boolean): void {
  const link = `${origin}/invite#${user.login}.${code}`;
  if (json) {
    printJson({ user, link, expiresAt });
    return;
  }
  writeStderr([
    `Send this link to ${user.name}. Whoever opens it first chooses the password for ${user.login}${user.isAdmin ? ', who can use and change everything' : ''}.`,
    `It works once, until ${formatTimestamp(expiresAt)} UTC. For another one: occ user reset ${user.login}`,
  ].join('\n'));
  writeStdout(link);
}

function addCommand(accounts: AccountStore, line: CommandLine, json: boolean): void {
  const login = loginOf(line);
  const origin = webOrigin(line);
  printInvitation(accounts.addUser({ login, name: flagText(line, 'name'), isAdmin: flagBoolean(line, 'admin') }), origin, json);
}

function resetCommand(accounts: AccountStore, line: CommandLine, json: boolean): void {
  const login = loginOf(line);
  const origin = webOrigin(line);
  printInvitation(accounts.resetPassword(login), origin, json);
}

async function listCommand(accounts: AccountStore, line: CommandLine, json: boolean): Promise<void> {
  rejectExtraArguments(line, 0, 'user list takes none');
  const users = accounts.listUsers();
  if (json) {
    printJson(users);
    return;
  }
  if (users.length === 0) {
    writeStdout('Nobody yet. Add yourself: occ user add <login> --admin');
    return;
  }
  const names = new Map((await listProjects(true)).map((project) => [project.id, project.name]));
  const projectsOf = ({ isAdmin, projects }: Account) => (isAdmin ? 'all (admin)' : projects
    .map(({ projectId, role }) => `${names.get(projectId) ?? projectId} (${role})`).join(', ') || '-');
  writeStdout(renderTable(
    ['LOGIN', 'NAME', 'STATE', 'LOGGED IN', 'PROJECTS'],
    users.map((user) => [user.login, user.name, user.state, String(user.sessions), projectsOf(user)]),
  ));
}

function disableCommand(accounts: AccountStore, line: CommandLine, json: boolean): void {
  const user = accounts.disableUser(loginOf(line));
  if (json) printJson({ user });
  else writeStdout(`disabled ${user.login}. What ${user.name} can open stays noted for: occ user enable ${user.login}`);
}

function enableCommand(accounts: AccountStore, line: CommandLine, json: boolean): void {
  const user = accounts.enableUser(loginOf(line));
  if (json) printJson({ user });
  else writeStdout(`enabled ${user.login}. The password is the one from before. For a link to a new one: occ user reset ${user.login}`);
}

function projectOf(line: CommandLine): string {
  const project = requirePositional(line, 1, 'project');
  rejectExtraArguments(line, 2, 'name one login and one project, and put a name with spaces in quotes');
  return project;
}

async function grantCommand(accounts: AccountStore, line: CommandLine, json: boolean): Promise<void> {
  const login = requirePositional(line, 0, 'login');
  const reference = projectOf(line);
  const role = ROLES.find((candidate) => candidate === flagText(line, 'role'));
  if (!role) throw new UsageError(`--role is required: ${ROLES.join(', ')}`);
  const project = await resolveProject(reference);
  const user = accounts.grant(login, project.id, role);
  if (json) printJson({ user, projectId: project.id, role });
  else writeStdout(`${user.login} is now ${role} of ${project.name} (${project.id})`);
}

async function revokeCommand(accounts: AccountStore, line: CommandLine, json: boolean): Promise<void> {
  const login = requirePositional(line, 0, 'login');
  const reference = projectOf(line);
  // By its id also when the project is in the trash or gone.
  let projectId = reference;
  if (!accounts.revoke(login, projectId)) {
    projectId = (await resolveProject(reference)).id;
    if (!accounts.revoke(login, projectId)) {
      throw new ApiError('not_found', `${login} was not given that project. \`occ user list\` shows who has which.`);
    }
  }
  if (json) printJson({ login, projectId });
  else writeStdout(`${login} can no longer open ${projectId}`);
}

function sessionsCommand(accounts: AccountStore, line: CommandLine, json: boolean): void {
  if (line.positionals[0] !== 'revoke') throw new UsageError('user sessions needs a subcommand: revoke');
  const login = loginOf(subLine(line, line.positionals.slice(1)));
  const revoked = accounts.revokeSessions(login);
  if (json) printJson({ login, revoked });
  else writeStdout(`logged ${login} out on ${revoked} device${revoked === 1 ? '' : 's'}`);
}
