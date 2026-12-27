// `occ status` — ask the running service how it is doing, with the operator's token.
import type { ServiceStatus } from '../../server/headless/service-status.ts';
import { rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, writeStdout } from '../output.ts';
import { createRemoteClient, remoteTarget } from '../remote-client.ts';

const TIMEOUT_MS = 30_000;

const gib = (bytes: number | null): string => (bytes === null ? 'unknown' : `${(bytes / 1024 ** 3).toFixed(1)} GiB`);

function describe({ ok, version, uptimeSeconds, checks, freeDiskBytes, jobs, waiting, modelProviders, limits }: ServiceStatus): string {
  const minutes = Math.floor(uptimeSeconds / 60);
  return [
    `CTD Edit Studio ${version}, up ${Math.floor(minutes / 60)}h ${minutes % 60}m: ${ok ? 'ready' : 'not ready'}`,
    ...checks.map((check) => (check.ok ? `ok    ${check.name}` : `fail  ${check.name} — ${check.hint}`)),
    `free  library ${gib(freeDiskBytes.library)}, media ${gib(freeDiskBytes.media)}, temporary files ${gib(freeDiskBytes.temporary)}`,
    `jobs  ${jobs.running} running, ${jobs.queued} queued, at most ${limits.unfinishedJobs}`,
    ...jobs.unfinished.map(({ id, projectId, kind, status, progress }) => (
      `      ${id}  ${kind}  ${status}  ${Math.floor(progress * 100)}%  project ${projectId}`
    )),
    `wait  ${waiting ? `${waiting.approvals} approvals, ${waiting.questions} questions` : 'unknown, because the library cannot be read: see occ logs'}`,
    modelProviders.length ? `agent ${modelProviders.join(', ')}` : 'agent off, because no model provider is set up',
  ].join('\n');
}

export async function runStatusCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['data-dir', 'json']);
  if (line.positionals.length) throw new UsageError('status takes no positional arguments');
  const client = createRemoteClient(await remoteTarget(line));
  const status = await client.call('get_service_status', {}, { timeoutMs: TIMEOUT_MS }) as unknown as ServiceStatus;
  if (json) printJson(status);
  else writeStdout(describe(status));
  if (!status.ok) throw new CliError('The service is not ready.');
}
