// `occ media ...` — the project's media pool. Read-only: importing belongs to the
// running service (`occ remote`) and the app, so that there is one ingest path.
import { rejectUnknownFlags, type CommandLine } from '../args.ts';
import { UsageError } from '../errors.ts';
import { printJson, renderTable, writeStdout } from '../output.ts';
import { readProjectDoc, resolveProject } from '../store.ts';
import { GLOBAL_FLAGS, projectReference, subLine } from './common.ts';

const FLAGS = [...GLOBAL_FLAGS, 'kind'] as const;

export async function runMediaCommand(
  positionals: readonly string[],
  commandLine: CommandLine,
  json: boolean,
): Promise<void> {
  rejectUnknownFlags(commandLine, FLAGS);
  const [subcommand, ...rest] = positionals;
  const line = subLine(commandLine, rest);
  switch (subcommand) {
    case 'ls':
    case 'list':
      return listCommand(line, json);
    case undefined:
      throw new UsageError('media needs a subcommand: ls');
    default:
      throw new UsageError(`unknown media subcommand "${subcommand}". To import files, use upload or import_assets of occ remote, or the app.`);
  }
}

async function listCommand(line: CommandLine, json: boolean): Promise<void> {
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
