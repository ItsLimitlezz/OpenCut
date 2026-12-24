// `occ logs` — the log of the service, read from the library, so it also tells why a service has stopped.
import { DEFAULT_LOG_ENTRIES, LOG_LEVELS, type LogLevel, readServiceLog } from '../../server/headless/service-log.ts';
import { flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { UsageError } from '../errors.ts';
import { formatTimestamp, printJson, writeStderr, writeStdout } from '../output.ts';
import { positiveInteger } from './common.ts';

export async function runLogsCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['lines', 'level', 'data-dir', 'json']);
  if (line.positionals.length) throw new UsageError('logs takes no positional arguments');
  const limit = positiveInteger(flagText(line, 'lines') ?? String(DEFAULT_LOG_ENTRIES), 'lines');
  const level = (flagText(line, 'level') ?? 'info') as LogLevel;
  if (!LOG_LEVELS.includes(level)) throw new UsageError(`--level expects ${LOG_LEVELS.join(', ')}, got "${level}"`);
  const entries = await readServiceLog({ limit, level });
  if (json) printJson({ entries });
  else if (!entries.length) writeStderr('The log has no such entries. Only `occ serve` writes to it.');
  else writeStdout(entries.map(({ time, level: seriousness, message }) => `${formatTimestamp(time)}  ${seriousness.padEnd(5)}  ${message}`).join('\n'));
}
