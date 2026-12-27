// Command routing. Nothing here may be imported before cli/profile.ts applied the
// profile override, which is why cli/main.ts imports this module dynamically:
// server/runtime-profile.ts freezes the active profile when it is first imported,
// and a static import chain from main.ts would freeze it too early.
import { flagBoolean, type CommandLine } from './args.ts';
import { loadServiceToken } from './service-token.ts';
import { seedKeystore } from '../server/keystore.ts';
import { UsageError } from './errors.ts';
import { runDoctorCommand } from './commands/doctor.ts';
import { runEditCommand } from './commands/edit.ts';
import { runExportCommand } from './commands/export.ts';
import { runItemCommand } from './commands/item.ts';
import { runMediaCommand } from './commands/media.ts';
import { runMcpCommand } from './commands/mcp.ts';
import { runProjectCommand } from './commands/project.ts';
import { runRenderCommand } from './commands/render.ts';
import { runTimelineCommand } from './commands/timeline.ts';
import { runToolsCommand } from './commands/tools.ts';
import { runWhereCommand } from './commands/where.ts';
import { subLine } from './commands/common.ts';
import { requireLibraryInPlace } from '../server/library-move/guard.ts';

/** These say how it is about the library, or do not need it. */
const WITHOUT_LIBRARY = new Set(['doctor', 'where', 'status', 'logs', 'mcp', 'finish-move']);

export async function runCommand(commandLine: CommandLine): Promise<void> {
  const json = flagBoolean(commandLine, 'json');
  const [group, ...positionals] = commandLine.positionals;
  if (group !== undefined && !WITHOUT_LIBRARY.has(group)) await requireLibraryInPlace();
  if (group === 'serve' || group === 'mcp') await loadServiceToken();
  // Local CLI operations must honor the same configured path limits as MCP.
  seedKeystore({});
  switch (group) {
    case 'doctor':
      return runDoctorCommand(subLine(commandLine, positionals), json);
    case 'serve': {
      const { runServeCommand } = await import('./commands/serve.ts');
      return runServeCommand(subLine(commandLine, positionals), json);
    }
    case 'finish-move': {
      const { runFinishMoveCommand } = await import('./commands/finish-move.ts');
      return runFinishMoveCommand(commandLine);
    }
    case 'status': {
      const { runStatusCommand } = await import('./commands/status.ts');
      return runStatusCommand(subLine(commandLine, positionals), json);
    }
    case 'logs': {
      const { runLogsCommand } = await import('./commands/logs.ts');
      return runLogsCommand(subLine(commandLine, positionals), json);
    }
    case 'key': {
      const { runKeyCommand } = await import('./commands/key.ts');
      return runKeyCommand(subLine(commandLine, positionals), json);
    }
    case 'user': {
      const { runUserCommand } = await import('./commands/user.ts');
      return runUserCommand(subLine(commandLine, positionals), json);
    }
    case 'backup': {
      const { runBackupCommand } = await import('./commands/backup.ts');
      return runBackupCommand(subLine(commandLine, positionals), json);
    }
    case 'project':
      return runProjectCommand(positionals, commandLine, json);
    case 'timeline':
      return runTimelineCommand(positionals, commandLine, json);
    case 'tools':
      return runToolsCommand(positionals, commandLine, json);
    case 'edit':
      return runEditCommand(subLine(commandLine, positionals), json);
    case 'item':
      return runItemCommand(positionals, commandLine, json);
    case 'media':
      return runMediaCommand(positionals, commandLine, json);
    case 'mcp':
      return runMcpCommand(commandLine, json);
    case 'render':
      return runRenderCommand(subLine(commandLine, positionals), json);
    case 'export':
      return runExportCommand(positionals, commandLine, json);
    case 'verify': {
      const { runVerifyCommand } = await import('./commands/verify.ts');
      return runVerifyCommand(subLine(commandLine, positionals), json);
    }
    case 'where':
      return runWhereCommand(commandLine, json);
    case undefined:
      throw new UsageError('missing command');
    default:
      throw new UsageError(`unknown command "${group}"`);
  }
}
