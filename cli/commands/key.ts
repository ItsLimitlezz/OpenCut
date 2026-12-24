// `occ key ...` — machine keys for remote clients. Only a terminal on the server can
// issue or revoke them; the headless API has no operation for it.
import { ApiError, SCOPES, type Scope } from '../../server/headless/contract.ts';
import { issueMachineKey, listMachineKeys, revokeMachineKey, type MachineKey } from '../../server/headless/machine-keys.ts';
import { flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { EXIT_FAILURE, EXIT_USAGE, failure, UsageError } from '../errors.ts';
import { formatTimestamp, printJson, renderTable, writeStderr, writeStdout } from '../output.ts';
import { resolveProject } from '../store.ts';
import { requirePositional, subLine } from './common.ts';

const FLAGS = ['json', 'data-dir'];
const UNIT_MS: Readonly<Record<string, number>> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `line.positionals` starts after `key`: create, list or revoke. */
export async function runKeyCommand(line: CommandLine, json: boolean): Promise<void> {
  const [subcommand, ...rest] = line.positionals;
  const own = subLine(line, rest);
  try {
    switch (subcommand) {
      case 'create':
        return await createCommand(own, json);
      case 'list':
        return await listCommand(own, json);
      case 'revoke':
        return await revokeCommand(own, json);
      case undefined:
        throw new UsageError('key needs a subcommand: create | list | revoke');
      default:
        throw new UsageError(`unknown key subcommand "${subcommand}"`);
    }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw failure(error.code === 'invalid_request' ? EXIT_USAGE : EXIT_FAILURE, error.code, error.message);
  }
}

/** Ignoring the rest would, for example, revoke only the first of two keys. */
function rejectExtraArguments(line: CommandLine, expected: number, hint: string): void {
  if (line.positionals.length > expected) throw new UsageError(`too many arguments: ${hint}`);
}

function parseScopes(input: string | undefined, limitedToProject: boolean): Scope[] {
  if (input === undefined) {
    throw new UsageError(`--scopes is required: "all", or a comma-separated choice of ${SCOPES.join(', ')}`);
  }
  // Whoever works on projects does not need the log of the service, so that has to be named.
  if (input === 'all') return SCOPES.filter((scope) => scope !== 'operate' && (scope !== 'create' || !limitedToProject));
  // issueMachineKey refuses unknown names.
  return input.split(',').map((scope) => scope.trim() as Scope);
}

function parseLifetime(input: string): number {
  // Five digits keep the result inside the range of a Date.
  const [, amount, unit] = /^([1-9]\d{0,4})([mhd])$/.exec(input) ?? [];
  if (!amount || !unit) throw new UsageError(`--expires-in expects minutes, hours or days, such as 90m, 12h or 30d, got "${input}"`);
  return Number(amount) * UNIT_MS[unit]!;
}

async function createCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'scopes', 'project', 'expires-in']);
  const name = requirePositional(line, 0, 'key name');
  rejectExtraArguments(line, 1, 'put a name with spaces in quotes, and write scopes without spaces');
  const reference = flagText(line, 'project');
  const scopes = parseScopes(flagText(line, 'scopes'), reference !== undefined);
  const lifetime = flagText(line, 'expires-in');
  const expiresAt = lifetime === undefined ? undefined : Date.now() + parseLifetime(lifetime);
  const project = reference === undefined ? undefined : await resolveProject(reference);

  const { key, token } = await issueMachineKey({ name, scopes, projectId: project?.id, expiresAt });
  if (json) {
    printJson({ key, token });
    return;
  }
  writeStderr([
    `Created key ${key.id}`,
    `  name     ${key.name}`,
    `  scopes   ${key.scopes.join(', ')}`,
    `  project  ${project ? `${project.name} (${project.id})` : 'all projects'}`,
    `  expires  ${key.expiresAt === undefined ? 'never' : `${formatTimestamp(key.expiresAt)} UTC`}`,
    `To revoke it: occ key revoke ${key.id}`,
    'The token is shown only now. Keep it in a file that only its user can read.',
  ].join('\n'));
  writeStdout(token);
}

function stateOf(key: MachineKey): 'active' | 'expired' | 'revoked' {
  if (key.revokedAt !== undefined) return 'revoked';
  return key.expiresAt !== undefined && key.expiresAt <= Date.now() ? 'expired' : 'active';
}

async function listCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, FLAGS);
  rejectExtraArguments(line, 0, 'key list takes none');
  const keys = (await listMachineKeys()).map((key) => ({ ...key, state: stateOf(key) }));
  if (json) {
    printJson(keys);
    return;
  }
  if (keys.length === 0) {
    writeStdout('No keys yet. Create one: occ key create <name> --scopes read,edit');
    return;
  }
  writeStdout(renderTable(
    ['ID', 'NAME', 'SCOPES', 'PROJECT', 'CREATED (UTC)', 'EXPIRES (UTC)', 'STATE'],
    keys.map((key) => [
      key.id,
      key.name,
      key.scopes.join(','),
      key.projectId ?? 'all',
      formatTimestamp(key.createdAt),
      key.expiresAt === undefined ? 'never' : formatTimestamp(key.expiresAt),
      key.state,
    ]),
  ));
}

async function revokeCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, FLAGS);
  const id = requirePositional(line, 0, 'key id');
  rejectExtraArguments(line, 1, 'revoke one key at a time');
  const key = await revokeMachineKey(id);
  // The id is not echoed: someone may have pasted the token instead.
  if (!key) throw new ApiError('not_found', 'No key has that id. `occ key list` shows the ids.');
  if (json) printJson({ key });
  else writeStdout(`revoked ${key.id}  ${key.name}`);
}
