// `occ verify` — read-only check of the local library, also while a service uses it.
import { checkLibrary } from '../../server/storage/library-check.ts';
import { rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, writeStdout } from '../output.ts';

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

export async function runVerifyCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['data-dir', 'json']);
  if (line.positionals.length) throw new UsageError('verify takes no positional arguments');
  const report = await checkLibrary();
  if (!report) throw new CliError('There is no library here yet. `occ where` shows the folder, and --data-dir chooses another one.');
  const { problems, unused, projects, libraryFormat } = report;
  const unusedBytes = unused.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
  if (json) printJson({ ok: problems.length === 0, ...report, unusedBytes });
  else {
    writeStdout(`${projects} projects, library format ${libraryFormat ?? 'unknown'}`);
    for (const { message } of problems) writeStdout(`problem  ${message}`);
    for (const { name, sizeBytes } of unused) writeStdout(`unused   ${name}  ${megabytes(sizeBytes)}`);
    if (unused.length) writeStdout(`Nothing uses these ${unused.length} media files (${megabytes(unusedBytes)}). They do no harm and were not deleted.`);
  }
  if (problems.length) throw new CliError(`The library has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}. Restore what is missing from a backup.`);
}
