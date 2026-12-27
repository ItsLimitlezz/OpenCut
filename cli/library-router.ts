// The commands that need the library and little else. An update of the server runs them while nobody can work,
// and loading everything behind router.ts takes seconds each time. So they are a bundle of their own.
// The rule of router.ts holds here too: nothing may import this before cli/profile.ts applied the override.
import { seedKeystore } from '../server/keystore.ts';
import { requireLibraryInPlace } from '../server/library-move/guard.ts';
import { flagBoolean, type CommandLine } from './args.ts';
import { runBackupCommand } from './commands/backup.ts';
import { subLine } from './commands/common.ts';
import { runUserCommand } from './commands/user.ts';
import { runWhereCommand } from './commands/where.ts';
import { UsageError } from './errors.ts';

export async function runCommand(commandLine: CommandLine): Promise<void> {
  const json = flagBoolean(commandLine, 'json');
  const [group, ...positionals] = commandLine.positionals;
  if (group !== 'where') await requireLibraryInPlace(); // `where` says how it is about the library.
  seedKeystore({}); // The folder of the media is a setting.
  switch (group) {
    case 'backup':
      return runBackupCommand(subLine(commandLine, positionals), json);
    case 'user':
      return runUserCommand(subLine(commandLine, positionals), json);
    case 'where':
      return runWhereCommand(commandLine, json);
    default:
      throw new UsageError(`unknown command "${group}"`);
  }
}
