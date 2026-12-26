// Rendering single graphics with transparency. Loads Remotion, so only the worker imports it.
import type { TimelineState } from '../../../src/editor/types.ts';
import { renderClip } from '../../plugins/export-rendering.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import type { JobTask } from '../job-kinds.ts';
import type { GraphicCodec } from './export-package.ts';

export type Update = Parameters<JobTask>[1]['update'];

/** The renders take most of the time, so they get most of the bar. */
const RENDER_SHARE = 0.9;

/** Renders one graphic after another, and says how far they are together. */
export function graphicRenderer(codec: GraphicCodec, totalFrames: number, folder: string, update: Update): (state: TimelineState, file: string) => Promise<void> {
  let done = 0;
  return async (state, file) => {
    const frames = state.items[0]!.durationInFrames;
    const show = (part: number) => update({
      phase: 'rendering',
      progress: totalFrames ? RENDER_SHARE * Math.min(1, (done + frames * part) / totalFrames) : 0,
      processedFrames: Math.floor(done + frames * part),
      totalFrames,
    });
    show(0);
    // Again, because media and free space may have gone since the export was accepted.
    const { plan, cleanup } = await acceptExportSubmission({ state }, { outputDirectory: folder });
    await renderClip({ state: plan.state, outputLocation: file, codec, transparent: true, onProgress: show }).finally(cleanup);
    done += frames;
    show(0);
  };
}

/** Packing says that it is alive, but not more often than anybody looks. */
export function packingProgress(update: Update): () => void {
  let toldAt = 0;
  return () => {
    if (Date.now() - toldAt < 1000) return;
    toldAt = Date.now();
    update({ phase: 'finalizing', progress: 0.95 });
  };
}
