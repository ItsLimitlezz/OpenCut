// `occ remote`: work on a project that another machine's service keeps. It must run
// with nothing but Node, so it imports only the client modules and Node built-ins.
import { createReadStream } from 'node:fs';
import { text } from 'node:stream/consumers';
import type { JsonObject } from '../../server/headless/contract.ts';
import { flagBoolean, flagText, GLOBAL_FLAGS, positional, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, EXIT_UNREACHABLE, EXIT_USAGE, failure, UsageError } from '../errors.ts';
import { printJson, renderTable, writeStderr, writeStdout } from '../output.ts';
import { createRemoteClient, remoteTarget, type RemoteClient } from '../remote-client.ts';
import { downloadArtifact, saveFrames, uploadFile, waitForJob, type OnProgress } from '../remote-transfer.ts';

/** GET operations, as far as this command shows it. */
interface Discovery {
  readonly principal: { readonly name: string; readonly scopes: readonly string[]; readonly projectId?: string };
  readonly version: string;
  readonly operations: readonly { readonly name: string; readonly scope: string; readonly description: string }[];
}

const COMMANDS = ['ops', 'upload', 'download', 'wait'];

/** Refuses flags and words the command would otherwise ignore. */
function expectUsage(line: CommandLine, words: number, flags: readonly string[]): void {
  rejectUnknownFlags(line, [...GLOBAL_FLAGS, 'url', 'token-file', 'timeout', ...flags]);
  const extra = line.positionals[words];
  if (extra !== undefined) throw new UsageError(`unexpected argument "${extra}"`);
}

function requiredFlag(line: CommandLine, name: string): string {
  const value = flagText(line, name);
  if (!value) throw new UsageError(`missing --${name}`);
  return value;
}

async function connect(line: CommandLine): Promise<RemoteClient> {
  return createRemoteClient(await remoteTarget(line));
}

/** Ends the command at once. Prints the reason in the same form as main.ts. */
function stop(json: boolean, exitCode: number, code: string, message: string, details?: JsonObject): never {
  writeStderr(json ? JSON.stringify({ error: { code, message, details } }) : message);
  process.exit(exitCode);
}

/**
 * For commands that make many requests: --timeout limits the whole command and not
 * each request. `unfinished` says what is left and how to continue.
 */
async function connectForAll(
  line: CommandLine,
  json: boolean,
  unfinished: () => { readonly message: string; readonly details?: JsonObject },
): Promise<RemoteClient> {
  const { timeoutMs, ...target } = await remoteTarget(line);
  if (timeoutMs !== undefined) {
    setTimeout(() => {
      const { message, details } = unfinished();
      stop(json, EXIT_UNREACHABLE, 'timeout', `Stopped by --timeout after ${timeoutMs / 1000} s. ${message}`, details);
    }, timeoutMs).unref();
  }
  return createRemoteClient(target);
}

async function operationArguments(line: CommandLine): Promise<JsonObject> {
  const given = flagText(line, 'args') ?? '{}';
  let json = given;
  if (given === '-') json = await text(process.stdin);
  else if (given.startsWith('@')) {
    json = await text(createReadStream(given.slice(1))).catch(() => {
      throw new UsageError(`Cannot read the arguments file ${given.slice(1)}.`);
    });
  }
  let args: unknown;
  try {
    args = JSON.parse(json);
  } catch (error) {
    throw new UsageError(`--args is not valid JSON: ${(error as Error).message}`);
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new UsageError('--args must be a JSON object, such as \'{"limit":10}\'.');
  }
  const projectId = flagText(line, 'project');
  if (projectId === undefined) return args as JsonObject;
  if ('projectId' in args && args.projectId !== projectId) {
    throw new UsageError('--project and the projectId in --args name different projects.');
  }
  return { ...args, projectId };
}

function editDistance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (const [index, letter] of [...from].entries()) {
    const next = [index + 1];
    for (let column = 0; column < to.length; column += 1) {
      next.push(Math.min(next[column] + 1, row[column + 1] + 1, row[column] + Number(letter !== to[column])));
    }
    row = next;
  }
  return row[to.length];
}

function closest(name: string, known: readonly string[]): string[] {
  return known
    // A part of the name is as good as a typo: "export" means start_export.
    .map((candidate) => ({ candidate, distance: candidate.includes(name) ? 1 : editDistance(name, candidate) }))
    .filter(({ candidate, distance }) => distance <= Math.max(2, candidate.length / 3))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map(({ candidate }) => candidate);
}

/** Turns the service's "no such path" into names to try, if the operation does not exist. */
async function explainUnknown(client: RemoteClient, name: string, error: unknown): Promise<unknown> {
  // invalid_response: "mcp" is a path of the service too, but answers in another form.
  if (!(error instanceof CliError) || !['not_found', 'method_not_allowed', 'invalid_response'].includes(String(error.report.code))) return error;
  const discovery = await client.operations().catch(() => undefined) as Discovery | undefined;
  const names = discovery?.operations.map((operation) => operation.name);
  if (!names || names.includes(name)) return error;
  const suggestions = closest(name, [...COMMANDS, ...names]);
  const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(' or ')}?` : '';
  return failure(
    EXIT_USAGE,
    'invalid_request',
    `There is no remote operation "${name}".${hint} \`occ remote ops\` lists what this key can use.`,
    { suggestions },
  );
}

async function runOperation(line: CommandLine, name: string): Promise<JsonObject> {
  const [command] = closest(name, COMMANDS);
  if (command && line.positionals.length > 1) {
    throw new UsageError(`"${name}" takes no further words. Did you mean \`occ remote ${command}\`?`);
  }
  expectUsage(line, 1, ['args']);
  const args = await operationArguments(line);
  const client = await connect(line);
  try {
    return await client.call(name, args);
  } catch (error) {
    throw await explainUnknown(client, name, error);
  }
}

function operationList({ principal, version, operations }: Discovery): string {
  const limit = principal.projectId ? `, only for project ${principal.projectId}` : '';
  return [
    `CTD Edit Studio ${version}, key "${principal.name}" (${principal.scopes.join(', ')})${limit}`,
    '',
    renderTable(['operation', 'scope', 'what it does'], operations.map(({ name, scope, description }) => (
      [name, scope, description.replace(/(?<=\.) .*/s, '')]
    ))),
    '',
    '`occ remote ops --json` also shows the arguments.',
  ].join('\n');
}

/** The same command with the same settings, to continue an upload or to wait again. */
function commandAgain(line: CommandLine, ...more: readonly string[]): string {
  const [command, ...rest] = line.positionals;
  const flags = ['project', 'name', 'url', 'token-file', 'data-dir', 'timeout'].flatMap((name) => {
    const value = flagText(line, name);
    if (value === undefined) return [];
    return value.startsWith('--') ? [`--${name}=${value}`] : [`--${name}`, value];
  });
  flags.push(...more);
  // A file whose name looks like a flag is only understood behind "--".
  const words = rest.some((word) => word.startsWith('--')) ? [command, ...flags, '--', ...rest] : [command, ...rest, ...flags];
  const quoted = words.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`));
  return `occ remote ${quoted.join(' ')}`;
}

function progressText(event: JsonObject): string {
  if (event.retryInSeconds !== undefined) return `The connection failed. Trying again in ${event.retryInSeconds} s.`;
  if (event.jobId !== undefined) {
    const frames = event.totalFrames === undefined ? [] : [`${event.processedFrames ?? 0} of ${event.totalFrames} frames`];
    const percent = `${Math.floor(Number(event.progress) * 100)}%`;
    return `Job ${event.jobId}: ${[event.status, percent, ...(event.phase ? [event.phase] : []), ...frames].join(', ')}`;
  }
  const what = event.uploadId === undefined ? `Artifact ${event.artifactId}` : `Upload ${event.uploadId}`;
  const [received, size] = [Number(event.receivedBytes), Number(event.sizeBytes)];
  return `${what}: ${Math.floor((received / size) * 100)}% of ${(size / 1e6).toFixed(1)} MB`;
}

async function runUpload(line: CommandLine, json: boolean, onProgress: OnProgress): Promise<JsonObject> {
  expectUsage(line, 2, ['name', 'resume']);
  const file = positional(line, 1, 'file to upload');
  const projectId = requiredFlag(line, 'project');
  const resume = flagText(line, 'resume');
  let uploadId = resume;
  const continueWith = (id: string): string => `The service keeps what it has. Continue with:\n  ${commandAgain(line, '--resume', id)}`;
  const client = await connectForAll(line, json, () => (uploadId === undefined
    ? { message: 'Nothing of the file was sent.' }
    : { message: continueWith(uploadId), details: { uploadId } }));
  process.once('SIGINT', () => {
    if (uploadId === undefined) process.exit(130);
    stop(json, 130, 'interrupted', `Stopped. ${continueWith(uploadId)}`, { uploadId });
  });
  try {
    return await uploadFile(client, {
      projectId,
      file,
      name: flagText(line, 'name'),
      resume,
      onProgress: (event) => {
        if (event.uploadId !== undefined) uploadId = String(event.uploadId);
        onProgress(event);
      },
    });
  } catch (error) {
    if (!json && uploadId !== undefined && error instanceof CliError && error.exitCode === EXIT_UNREACHABLE) {
      writeStderr(`Continue this upload with:\n  ${commandAgain(line, '--resume', uploadId)}`);
    }
    throw error;
  }
}

async function runDownload(line: CommandLine, json: boolean, onProgress: OnProgress): Promise<JsonObject> {
  expectUsage(line, 2, ['out', 'force']);
  const input = {
    artifactId: positional(line, 1, 'artifact id'),
    projectId: requiredFlag(line, 'project'),
    out: requiredFlag(line, 'out'),
    force: flagBoolean(line, 'force'),
    onProgress,
  };
  const client = await connectForAll(line, json, () => ({ message: 'Run the same command again to continue the download.' }));
  return downloadArtifact(client, input);
}

async function runWait(line: CommandLine, json: boolean, onProgress: OnProgress): Promise<JsonObject> {
  expectUsage(line, 2, []);
  const input = { jobId: positional(line, 1, 'job id'), projectId: requiredFlag(line, 'project'), onProgress };
  const client = await connectForAll(line, json, () => ({ message: `The job is not stopped. Wait again with:\n  ${commandAgain(line)}` }));
  return waitForJob(client, input);
}

/** An operation like the others, but its images would be megabytes of text on stdout. */
async function runRenderFrames(line: CommandLine): Promise<JsonObject> {
  expectUsage(line, 1, ['args', 'out', 'force']);
  const input = { args: await operationArguments(line), out: requiredFlag(line, 'out'), force: flagBoolean(line, 'force') };
  return saveFrames(await connect(line), input);
}

/** `line.positionals` starts after `remote`. Never opens the local library. */
export async function runRemoteCommand(line: CommandLine, json: boolean): Promise<void> {
  const command = positional(line, 0, 'remote operation; `occ remote ops` lists them');
  const onProgress: OnProgress = (event) => writeStderr(json ? JSON.stringify(event) : progressText(event));
  switch (command) {
    case 'ops': {
      expectUsage(line, 1, []);
      const discovery = await (await connect(line)).operations();
      return json ? printJson(discovery) : writeStdout(operationList(discovery as unknown as Discovery));
    }
    case 'upload':
      return printJson(await runUpload(line, json, onProgress));
    case 'download':
      return printJson(await runDownload(line, json, onProgress));
    case 'wait':
      return printJson(await runWait(line, json, onProgress));
    case 'render_frames':
      return printJson(await runRenderFrames(line));
    default:
      return printJson(await runOperation(line, command));
  }
}
