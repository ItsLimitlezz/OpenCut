// The process that cli/main.ts puts in front of `occ serve` when somebody moved the library in Settings.
// Not in the usage, because nobody has to run it by hand.
import { finishMove } from '../../server/library-move/run.ts';
import { readMove } from '../../server/library-move/plan.ts';
import { openMovingServer } from '../../server/web/moving.ts';
import type { CommandLine } from '../args.ts';
import { webFlags } from './serve-web.ts';

export async function runFinishMoveCommand(line: CommandLine): Promise<void> {
  const move = await readMove();
  if (!move || move.state === 'failed') return;
  const web = webFlags(line);
  const page = web && await openMovingServer(web.port, move.id).catch((error: unknown) => {
    console.error('[move] the page cannot show how far it is:', error); // No reason to stop.
  });
  try {
    await finishMove(page?.update);
  } finally {
    page?.close();
  }
}
