// `occ backup ...` — backups of the whole library in a folder outside it. Like the machine keys, only for
// a terminal on the server.
import { createBackup } from '../../server/backup/create.ts';
import type { Manifest } from '../../server/backup/manifest.ts';
import { openRepository, type Repository } from '../../server/backup/repository.ts';
import { restoreBackup } from '../../server/backup/restore.ts';
import { ApiError } from '../../server/headless/contract.ts';
import { flagBoolean, flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { failure, EXIT_FAILURE, UsageError } from '../errors.ts';
import { formatTimestamp, printJson, renderTable, writeStderr, writeStdout } from '../output.ts';
import { positiveInteger, rejectExtraArguments, subLine, withApiErrors } from './common.ts';

const FLAGS = ['json', 'data-dir'];
const SHOWN = 20;

/** `line.positionals` starts after `backup`. */
export async function runBackupCommand(line: CommandLine, json: boolean): Promise<void> {
  const [subcommand, ...rest] = line.positionals;
  const own = subLine(line, rest);
  return withApiErrors(async () => {
    switch (subcommand) {
      case 'create':
        return createCommand(own, json);
      case 'list':
        return listCommand(own, json);
      case 'verify':
        return verifyCommand(own, json);
      case 'restore':
        return restoreCommand(own, json);
      case 'prune':
        return pruneCommand(own, json);
      case undefined:
        throw new UsageError('backup needs a subcommand: create | list | verify | restore | prune');
      default:
        throw new UsageError(`unknown backup subcommand "${subcommand}"`);
    }
  });
}

function requireFolder(line: CommandLine, flag: 'to' | 'from'): string {
  const folder = flagText(line, flag)?.trim();
  if (!folder) throw new UsageError(`--${flag} is required: the folder of the backups`);
  return folder;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

const sizeOf = ({ files, originals }: Manifest) => [...files, ...originals.filter(({ isStored }) => isStored)]
  .reduce((sum, { sizeBytes = 0 }) => sum + sizeBytes, 0);

function summary(manifest: Manifest) {
  const { id, createdAt, appVersion, libraryFormat, files, originals, missing } = manifest;
  return {
    id,
    createdAt,
    appVersion,
    libraryFormat,
    files: files.length,
    sizeBytes: sizeOf(manifest),
    originals: originals.length,
    originalsStored: originals.filter(({ isStored }) => isStored).length,
    missing,
  };
}

/** Names of files, but not hundreds of them. */
function named(names: readonly string[]): string {
  const rest = names.length - SHOWN;
  return [...names.slice(0, SHOWN), ...(rest > 0 ? [`and ${rest} more`] : [])].map((name) => `\n  ${name}`).join('');
}

/** One whose list of files is damaged must not hide the others. */
async function readManifests(repository: Repository, ids: readonly string[]): Promise<{ readonly manifests: Manifest[]; readonly unreadable: string[] }> {
  const manifests: Manifest[] = [];
  const unreadable: string[] = [];
  for (const id of ids) {
    try {
      manifests.push(await repository.manifest(id));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'checksum_mismatch') throw error;
      unreadable.push(error.message);
    }
  }
  return { manifests, unreadable };
}

async function createCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'to', 'with-originals']);
  rejectExtraArguments(line, 0, 'backup create takes only --to');
  const manifest = await createBackup({ to: requireFolder(line, 'to'), withOriginals: flagBoolean(line, 'with-originals') });
  const { originals, missing } = manifest;
  if (json) {
    printJson(summary(manifest));
    return;
  }
  writeStdout(`${manifest.id}  ${manifest.files.length} files, ${megabytes(sizeOf(manifest))}`);
  const elsewhere = originals.filter(({ isStored }) => !isStored);
  if (elsewhere.length) {
    writeStderr(`Not in this backup: ${elsewhere.length} originals that were imported from where they are. Keep a copy of them, or add --with-originals.`);
  }
  if (missing.length) writeStderr(`Projects use media that the library no longer has:${named(missing)}`);
}

async function listCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'from']);
  rejectExtraArguments(line, 0, 'backup list takes only --from');
  const repository = await openRepository(requireFolder(line, 'from'));
  const { manifests, unreadable } = await readManifests(repository, await repository.ids());
  if (json) printJson(manifests.map(summary));
  else writeStdout(renderTable(
    ['ID', 'CREATED (UTC)', 'VERSION', 'FILES', 'SIZE', 'ORIGINALS'],
    manifests.map((manifest) => {
      const { id, createdAt, appVersion, files, originals, originalsStored, sizeBytes } = summary(manifest);
      return [id, formatTimestamp(createdAt), appVersion, String(files), megabytes(sizeBytes), `${originalsStored} of ${originals}`];
    }),
  ));
  if (unreadable.length) throw failure(EXIT_FAILURE, 'checksum_mismatch', unreadable.join('\n'));
}

async function verifyCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'from']);
  rejectExtraArguments(line, 1, 'name one backup, or none to check all');
  const repository = await openRepository(requireFolder(line, 'from'));
  const [chosen] = line.positionals;
  const ids = chosen === undefined ? await repository.ids() : [chosen];
  const { manifests, unreadable } = await readManifests(repository, ids);
  const problems = await repository.verify(manifests);
  if (problems.length || unreadable.length) {
    const damaged = new Set(problems.flatMap(({ usedBy }) => usedBy.map((use) => use.split(':', 1)[0]!)));
    const objects = problems.length
      ? `Check the disk, delete the damaged files named here from the folder of the backups, and make a new backup. It stores them again if the library still has them.${named(problems.map(({ problem, file, usedBy }) => `${problem}  ${file}  ${usedBy[0]}${usedBy.length > 1 ? `, and ${usedBy.length - 1} more` : ''}`))}`
      : '';
    throw failure(
      EXIT_FAILURE, 'checksum_mismatch',
      [`${damaged.size + unreadable.length} of ${ids.length} backups are damaged.`, ...unreadable, objects].filter(Boolean).join('\n'),
      problems,
    );
  }
  if (json) printJson({ verified: ids });
  else writeStdout(`${ids.length} backups are whole.`);
}

async function restoreCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'from', 'replace', 'keep-keys']);
  rejectExtraArguments(line, 1, 'restore one backup');
  const report = await restoreBackup({
    from: flagText(line, 'from'), id: line.positionals[0], replace: flagBoolean(line, 'replace'), keepKeys: flagBoolean(line, 'keep-keys'),
  });
  if (json) {
    printJson(report);
    return;
  }
  const { id, wasInterrupted, createdAt, unfinishedJobs, unfinishedRuns, withdrawnRequests, revokedKeys, brokenOriginals, missing, secrets, replaced } = report;
  writeStdout(wasInterrupted
    ? `Finished the interrupted restore of ${id}. To restore another backup, run the command again.`
    : `Restored ${id} from ${formatTimestamp(createdAt)} UTC.`);
  if (replaced.length) writeStdout(`What was there before is now here. Delete it when you no longer need it:${named(replaced)}`);
  if (brokenOriginals.length) {
    writeStdout(`${brokenOriginals.length} originals are not where they were. Before you start the service, run occ media relink <folder> --apply:${named(brokenOriginals.map(({ sourcePath }) => sourcePath))}`);
  }
  if (missing.length) writeStdout(`This media was already missing when the backup was made:${named(missing)}`);
  if (unfinishedJobs) writeStdout(`${unfinishedJobs} unfinished jobs go on when the service starts. None of them sends a paid request again.`);
  if (unfinishedRuns) writeStdout(`${unfinishedRuns} agent runs had not finished. They end when the service starts, because the original may have gone on with them. Start new ones.`);
  if (withdrawnRequests) writeStdout(`${withdrawnRequests} requests of agent runs are withdrawn: questions, and actions that may have been sent since the backup. Look at the accounts of the providers before you have an action requested again.`);
  if (revokedKeys) writeStdout(`${revokedKeys} machine keys are revoked. Create new ones with occ key create.`);
  if (secrets.length) writeStdout(`A backup has no secrets. Set these up again:${named(secrets)}`);
}

async function pruneCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, [...FLAGS, 'from', 'keep']);
  rejectExtraArguments(line, 0, 'backup prune takes only --from and --keep');
  const folder = requireFolder(line, 'from');
  const keep = positiveInteger(flagText(line, 'keep') ?? '', 'keep');
  const repository = await openRepository(folder);
  const release = await repository.claim();
  const result = await repository.prune(keep).finally(release);
  if (json) printJson(result);
  else writeStdout(`removed ${result.removed.length} backups, freed ${megabytes(result.freedBytes)}`);
}
