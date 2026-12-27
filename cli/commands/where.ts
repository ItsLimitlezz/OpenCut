// `occ where` — which library is this CLI talking to? The single most useful
// answer when a command seems to edit "nothing": dev profiles, a data-dir
// override, and the packaged app each point at a different library.
import { libraryFormatAt } from '../../server/storage/library-format.ts';
import { currentChoice } from '../../server/library-move/places.ts';
import { readMove } from '../../server/library-move/plan.ts';
import { storePath } from '../../server/storage/sqlite-store.ts';
import { rejectUnknownFlags, type CommandLine } from '../args.ts';
import { printJson, writeStdout } from '../output.ts';
import { profileReport } from '../profile.ts';

export async function runWhereCommand(commandLine: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(commandLine, ['json', 'data-dir', 'help']);
  let libraryFormat: number | null = null;
  try {
    libraryFormat = libraryFormatAt(storePath());
  } catch {
    // Above all, this has to say where a damaged library is. `occ verify` says what is wrong with it.
  }
  // Also when nobody can read the note about it.
  const isMoving = await readMove().then((move) => move !== null && move.state !== 'failed', () => true);
  const { projects, media } = currentChoice();
  // For docker/upgrade-headless.sh. It compares the format before and after a new version ran, and an older version
  // finds nothing in a folder that was chosen in Settings.
  const report = { ...await profileReport(), libraryFormat, isMoving, isMoved: Boolean(projects || media) };
  if (json) {
    printJson(report);
    return;
  }
  writeStdout(`profile      ${report.profileId} (${report.mode})`);
  writeStdout(`library      ${report.rootDir}`);
  if (report.isMoving) writeStdout('             It is being moved to another folder.');
  writeStdout(`format       ${report.libraryFormat ?? '-'}`);
  writeStdout(`projects     ${report.projectStoreIndex}`);
  writeStdout(`media        ${report.mediaDir}`);
  writeStdout(`keystore     ${report.keystorePath}`);
}
