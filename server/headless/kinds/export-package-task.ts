// The work of export-package.ts: renders graphics and puts them into an archive. Only the worker
// imports it. The draft for JianYing and CapCut is made by jianying-draft.ts.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { timelineToFcpxml } from '../../../src/export/fcpxml.ts';
import { EXPORT_MEDIA } from '../../plugins/export-plan.ts';
import type { JobTask } from '../job-kinds.ts';
import { writeZip, type ZipEntry } from '../zip.ts';
import type { Graphic, PackageInput } from './export-package.ts';
import { type ExportResult, outputFile } from './export.ts';
import { graphicRenderer } from './graphic-render.ts';
import { writeDraft } from './jianying-draft.ts';

const framesOf = (graphics: readonly Graphic[]) => graphics.reduce((sum, { state }) => sum + state.items[0]!.durationInFrames, 0);

export async function packageTask(input: PackageInput, { folder, update }: Pick<Parameters<JobTask>[1], 'folder' | 'update'>): Promise<ExportResult> {
  if (input.format === 'jianying') return writeDraft(input, folder, update);

  const { graphics } = input;
  const codec = input.format === 'motion_graphics' ? input.codec : 'prores';
  const render = graphicRenderer(codec, framesOf(graphics), folder, update);
  if (input.format === 'motion_graphics' && graphics.length === 1) {
    await render(graphics[0]!.state, outputFile(folder, codec));
    return { codec };
  }

  const rendered: string[] = [];
  const failed: string[] = [];
  async function* entries(): AsyncGenerator<ZipEntry> {
    const file = join(folder, `graphic.${EXPORT_MEDIA[codec].ext}`);
    for (const [index, { file: name, state }] of graphics.entries()) {
      try {
        await render(state, file);
      } catch (error) {
        // The project has a gap in its place then, which says what belongs there.
        if (input.format !== 'fcpxml') throw error;
        console.error('[headless] could not render a motion graphic for an editing project:', error);
        failed.push(state.items[0]!.name);
        continue;
      }
      yield { name, content: { file } };
      if (input.format === 'fcpxml') rendered.push(input.keys[index]!);
      await rm(file, { force: true }); // It is in the archive, and there may be many.
    }
    if (input.format === 'fcpxml') {
      const xml = timelineToFcpxml(input.timeline, { title: input.title, nleFormat: input.nle, motionGraphicRenderKeys: rendered });
      yield { name: input.file, content: { text: xml } };
    }
  }
  await writeZip(outputFile(folder, 'zip'), entries());
  return { codec: 'zip', ...(failed.length ? { output: { failedGraphics: failed } } : {}) };
}
