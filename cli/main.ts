// `occ` — OpenChatCut command line. `occ remote` works with a service elsewhere and
// must run from this file alone, so scripts/build-cli.mjs bundles main.ts with
// nothing but Node built-ins. Every other command works on the local library and
// comes from router.ts or library-router.ts, which become files of their own.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { flagBoolean, flagText, parseCommandLine } from './args.ts';
import { CliError, EXIT_OK, EXIT_USAGE } from './errors.ts';
import { writeStderr, writeStdout } from './output.ts';
import { applyGlobalOptions, profileReport } from './profile.ts';

const USAGE = `occ — OpenChatCut command line

Usage
  occ doctor [--json]
  occ serve [--port 5199] [--socket <path>] [--json]
            [--web-origin <https address> [--web-port 5200] [--web-dir dist]]
  occ status [--json]
  occ logs [--lines 100] [--level info|warn|error] [--json]
  occ key create <name> --scopes read,edit|all [--project <project>] [--expires-in 30d] [--json]
  occ key list [--json]
  occ key revoke <id> [--json]
  occ user add <login> [--name <name>] [--admin] [--web-origin <origin>] [--json]
  occ user list [--json]
  occ user disable|enable <login> [--json]
  occ user reset <login> [--web-origin <origin>] [--json]
  occ user grant <login> <project> --role owner|editor|viewer [--json]
  occ user revoke <login> <project> [--json]
  occ user sessions revoke <login> [--json]
  occ backup create --to <folder> [--with-originals] [--json]
  occ backup list --from <folder> [--json]
  occ backup verify [<id>] --from <folder> [--json]
  occ backup restore [<id>] --from <folder> [--replace] [--keep-keys] [--json]
  occ backup prune --from <folder> --keep <number> [--json]
  occ project list [--all] [--json]
  occ project show [<project>] [--doc] [--json]
  occ project new <name> [--size 1920x1080] [--fps 30] [--json]
  occ timeline show [<project>] [--json]
  occ timeline items [<project>] [--track <track id>] [--timeline <id>] [--json]
  occ media ls [<project>] [--json]
  occ media relink <folder> [--apply] [--accept-unverified] [--json]
  occ render [<project>] --out <file> [--resolution 1080p] [--fps 30] [--codec h264] [--from <frame|4s>] [--to <frame|4s>] [--dry-run] [--quiet]
  occ export jianying [<project>] [--draft-name <name>] [--out-dir <dir>] [--json]
  occ item move <clip> [--track <track>] [--start <frame|4s>] [--apply]
  occ item trim <clip> [--start <frame|4s>] [--duration <frames|4s>] [--fade-in <s>] [--fade-out <s>] [--ripple] [--apply]
  occ item split <clip> --at <frame|4s> [--apply]
  occ item rm <clip> [--ripple] [--apply]
  occ item dup <clip> [--apply]
  occ tools ls [--all] [--json]
  occ tools call <tool> [--args '<json>' | --args @file.json] [--apply] [--json]
  occ edit --ops '[{"tool":"set_aspect_ratio","args":{"ratio":"9:16"}}]' [--apply] [--json]
  occ mcp [--url <url>] [--launch <command>] [--timeout <ms>] [--no-launch]
  occ verify [--json]
  occ where [--json]

  occ remote ops [--json]
  occ remote <operation> [--args '<json>' | @file | -] [--project <id>]
  occ remote upload <file> --project <id> [--name <name>] [--resume <upload id>]
  occ remote download <artifact id> --project <id> --out <file or folder> [--force]
  occ remote wait <job id> --project <id>
  occ remote render_frames --project <id> --out <folder> [--args '<json>'] [--force]

Global flags
  --project <id|prefix|name>   project to act on (default: most recently updated);
                               without it, \`occ key create\` makes a key for all projects;
                               \`occ remote\` takes only an id and has no default
  --data-dir <path>            use a specific OpenChatCut library instead of the active profile
  --json                       machine-readable output on stdout, errors as JSON on stderr
  --help                       this text

Local edits
  Edits are written only with --apply: one offline edit session that commits
  atomically through the same revision check the app uses, and snapshots a pre-edit
  version, so every committed command is undoable from the app's version history.
  Without --apply the draft is discarded and the project is left untouched.

Remote
  \`occ remote\` works on a project that a service (\`occ serve\`) keeps, on this or
  another machine. It needs only Node and this one file. \`occ remote ops\` lists the
  operations that the key may use. The result is JSON on stdout; progress and errors
  go to stderr, as one JSON object per line with --json. Changes are made at once.
    --url <origin>             the service, or OCC_URL (default: the one on this machine)
    --token-file <path>        file with the machine key, or OCC_TOKEN_FILE; required with a URL
    --timeout <seconds>        limit for the whole command (default: none)
  Keys are made on the server with \`occ key create\`, which shows the token only once.
  \`occ serve --socket <path>\` also listens on a Unix socket, for SSH port forwarding.

Web editor
  With --web-origin, the service also offers the editor to people who have an account.
  It listens on 127.0.0.1 and --web-port. A proxy in front of it, such as Caddy, answers
  at the https address, ends TLS there and passes on the Host header. --web-dir is the
  folder with the built editor.

Exit codes
  0  done
  1  any other failure
  2  wrong command or arguments
  Only \`occ remote\` and \`occ status\` use the following:
  3  the project has changed, is busy, or is not in a state that allows this
  4  the key is missing, not valid or not allowed to do this
  5  the job failed or was cancelled
  6  no valid answer from the service, or --timeout was reached

Service
  \`occ status\` asks the service on this machine, or the one in OCC_URL, how it is doing.
  The exit code is 1 if it is not ready and 6 if it does not answer. \`occ logs\` prints the
  newest entries of the log in the library of this machine, also when no service runs.
  Credentials are not in the log.

Web editor
  \`occ user\` decides who may log in to the web editor and open which projects. \`add\`
  and \`reset\` print a link with which the person chooses a password. The first account
  needs --admin. An admin can open every project and use what costs money.

Projects
  <project> accepts a full id, a unique id prefix, or a unique name.`;

const MCP_USAGE = `
MCP bridge
  \`occ mcp\` speaks MCP over stdio and forwards every request to the local
  OpenChatCut HTTP endpoint (default http://127.0.0.1:5199/api/external-mcp/mcp).
  Use it from MCP clients that launch a command instead of an HTTP server:

    {"mcpServers":{"openchatcut":{"command":"occ","args":["mcp"]}}}

  stdout carries only JSON-RPC; diagnostics go to stderr. If the endpoint is
  not reachable, occ starts OpenChatCut automatically: the installed desktop
  app, a development electron build, or the Vite dev server from a checkout.
  Override with --launch '<command>' or OPENCHATCUT_MCP_LAUNCH=<command>;
  wait up to --timeout <ms> (default 60000, or OPENCHATCUT_MCP_LAUNCH_TIMEOUT);
  disable auto-launch with --no-launch. Point at another instance with
  --url <url> or OPENCHATCUT_MCP_URL. The bearer token comes from
  OPENCHATCUT_MCP_TOKEN_FILE, OPENCHATCUT_MCP_TOKEN or the active profile's stored token file.`;

async function isInLibrary(path: string): Promise<boolean> {
  const { rootDir } = await profileReport();
  return `${resolve(path)}${sep}`.startsWith(`${rootDir}${sep}`);
}

/** By name, not instanceof: in the bundle, the router's errors come from its own copy of errors.ts. */
async function asCliError(error: unknown): Promise<CliError> {
  if (error instanceof Error) {
    if (error.name === 'CliError' || error.name === 'UsageError') return error as CliError;
    if (['ExternalEditorCallError', 'LibraryFormatError', 'UnfinishedRestoreError', 'LibraryPlaceError'].includes(error.name)) return new CliError(error.message);
    const { code, syscall, path, message } = error as NodeJS.ErrnoException;
    if (code === 'ERR_SQLITE_ERROR' || (syscall !== undefined && path !== undefined && await isInLibrary(path))) {
      return new CliError(
        `The library cannot be read or written (${message}). Check its folder and the free space, and run this as the user who owns it.`,
      );
    }
    if (syscall !== undefined) return new CliError(message);
  }
  const text = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
  return new CliError(`unexpected failure: ${text}`);
}

/** Those of library-router.ts, which starts much faster. */
const LIBRARY_COMMANDS = ['backup', 'user', 'where'];

/** Dynamic, because importing a router freezes the profile that --data-dir selects. */
async function loadRouter(group: string): Promise<Pick<typeof import('./router.ts'), 'runCommand'>> {
  // What libraries will drop one day is news for developers, not for everyone who types a command.
  if (!process.noDeprecation) process.noDeprecation = true; // Read-only if the option of Node has set it.
  try {
    return await (LIBRARY_COMMANDS.includes(group) ? import('./library-router.ts') : import('./router.ts'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new CliError(
      `This command needs the full OpenChatCut installation with its dependencies. \`occ remote\` works without it.\n(${(error as Error).message})`,
    );
  }
}

/**
 * Before the service opens the library, a move of it that somebody asked for in Settings is carried out. In a process
 * of its own, because one that has loaded the router keeps the folder that it found then.
 */
async function finishMove(argv: readonly string[]): Promise<void> {
  if (!existsSync(join(homedir(), '.openchatcut', 'pending-move.json'))) return; // movePath() in server/library-move/plan.ts.
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...argv.map((word) => (word === 'serve' ? 'finish-move' : word))], {
    stdio: ['ignore', process.stderr, process.stderr],
  });
  const stop = () => {
    child.kill('SIGKILL'); // Safe at any moment: the next start goes on.
    process.exit(1);
  };
  process.once('SIGTERM', stop).once('SIGINT', stop);
  const [status] = await once(child, 'exit') as [number | null];
  process.off('SIGTERM', stop).off('SIGINT', stop);
  if (status !== 0) throw new CliError('The move of the library was interrupted. The next start goes on with it.');
}

async function run(argv: readonly string[]): Promise<number> {
  const commandLine = parseCommandLine(argv);
  const { flags } = commandLine;
  const [group, ...positionals] = commandLine.positionals;
  if (group === undefined || flags.has('help')) {
    writeStdout(`${USAGE}\n${MCP_USAGE}`);
    return flags.has('help') ? EXIT_OK : EXIT_USAGE;
  }
  try {
    applyGlobalOptions({ dataDir: flagText(commandLine, 'data-dir') });
    if (group === 'remote') {
      const { runRemoteCommand } = await import('./commands/remote.ts');
      await runRemoteCommand({ positionals, flags }, flagBoolean(commandLine, 'json'));
    } else {
      if (group === 'serve') await finishMove(argv);
      const { runCommand } = await loadRouter(group);
      await runCommand(commandLine);
    }
    return EXIT_OK;
  } catch (error) {
    const { name, message, exitCode, report } = await asCliError(error);
    if ((flags.get('json') ?? 'false') !== 'false') writeStderr(JSON.stringify({ error: report }));
    else writeStderr(name === 'UsageError' ? `${message}\nRun \`occ --help\` for usage.` : message);
    return exitCode;
  }
}

process.exitCode = await run(process.argv.slice(2));
