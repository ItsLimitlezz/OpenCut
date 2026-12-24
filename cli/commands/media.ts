// `occ media ...` — the project's media pool, and originals of the whole library that have moved.
// Importing belongs to the running service (`occ remote`) and the app, so that there is one ingest path.
import { resolve } from 'node:path';
import { relinkMedia } from '../../server/backup/relink.ts';
import { flagBoolean, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, renderTable, writeStderr, writeStdout } from '../output.ts';
import { readProjectDoc, resolveProject } from '../store.ts';
import { GLOBAL_FLAGS, projectReference, rejectExtraArguments, requirePositional, subLine, withApiErrors } from './common.ts';

const FLAGS = [...GLOBAL_FLAGS, 'kind'] as const;

export async function runMediaCommand(
  positionals: readonly string[],
  commandLine: CommandLine,
  json: boolean,
): Promise<void> {
  const [subcommand, ...rest] = positionals;
  const line = subLine(commandLine, rest);
  switch (subcommand) {
    case 'ls':
    case 'list':
      return listCommand(line, json);
    case 'relink':
      return withApiErrors(() => relinkCommand(line, json));
    case undefined:
      throw new UsageError('media needs a subcommand: ls | relink');
    default:
      throw new UsageError(`unknown media subcommand "${subcommand}". To import files, use upload or import_assets of occ remote, or the app.`);
  }
}

async function relinkCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['json', 'data-dir', 'apply', 'accept-unverified']);
  const folder = resolve(requirePositional(line, 0, 'folder with the media'));
  rejectExtraArguments(line, 1, 'search one folder at a time');
  const report = await relinkMedia({ folder, apply: flagBoolean(line, 'apply'), acceptUnverified: flagBoolean(line, 'accept-unverified') });
  const { found, unverified, notFound, applied } = report;
  if (json) printJson(report);
  else {
    for (const { sourcePath, path } of found) writeStdout(`${applied ? 'relinked ' : 'found    '}  ${sourcePath} -> ${path}`);
    for (const { sourcePath, candidates } of unverified) writeStdout(`unsure     ${sourcePath} -> ${candidates.join(' or ')}`);
    for (const { sourcePath } of notFound) writeStdout(`not found  ${sourcePath}`);
    if (!found.length && !unverified.length && !notFound.length) writeStdout('Every original is where the library expects it.');
    if (found.length && !applied) writeStderr('Nothing has changed yet. Add --apply to use the found files.');
    if (unverified.length) writeStderr('No checksum was recorded for the unsure ones. If a single file is named and it is the right one, add --accept-unverified.');
  }
  const left = unverified.length + notFound.length;
  if (applied && left) throw new CliError(`${left} originals are still missing. Search another folder for them.`);
}

async function listCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, FLAGS);
  const project = await resolveProject(projectReference(line));
  const doc = await readProjectDoc(project.id);
  const assets = doc.assets.map((asset) => ({
    id: asset.id,
    kind: asset.kind,
    name: asset.name,
    src: asset.src,
    durationInFrames: asset.durationInFrames,
    width: asset.width ?? null,
    height: asset.height ?? null,
    folderId: asset.folderId ?? null,
    sourceFilename: asset.sourceFilename ?? null,
  }));
  if (json) {
    printJson({ projectId: project.id, assets });
    return;
  }
  if (assets.length === 0) {
    writeStdout(`No media in ${project.name}. Import files in the app's media pool.`);
    return;
  }
  writeStdout(renderTable(
    ['ASSET', 'KIND', 'NAME', 'DURATION', 'SIZE', 'SRC'],
    assets.map((asset) => [
      asset.id,
      asset.kind,
      asset.name,
      `${asset.durationInFrames}f`,
      asset.width && asset.height ? `${asset.width}x${asset.height}` : '-',
      asset.src.split('/').pop() ?? asset.src,
    ]),
  ));
}
