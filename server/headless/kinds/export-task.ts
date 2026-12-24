// The rendering of an export. Loads Remotion, so only the worker imports it.
import { stat } from 'node:fs/promises';
import type { ProjectDoc } from '../../../src/editor/types.ts';
import { uploadDir } from '../../media-dir.ts';
import type { ExportRequest } from '../../plugins/export-plan.ts';
import { renderExportPlan, setUploadsDirProvider } from '../../plugins/export-rendering.ts';
import { assertNonEmptyExportBytes } from '../../plugins/export-runtime.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import type { JobTask } from '../job-kinds.ts';
import { type ExportInput, type ExportResult, outputFile } from './export.ts';

export const exportTask: JobTask<ExportInput, ExportResult> = async (input, { folder, update }) => {
  setUploadsDirProvider(uploadDir);
  const project = input.project as ProjectDoc;
  const state = project.timelines.find(({ id }) => id === input.timelineId);
  // Again, because media and free space may have gone since the export was accepted. The links to originals
  // are there already, unless this job comes from a backup.
  const { plan, cleanup } = await acceptExportSubmission({ ...input, state } satisfies ExportRequest, { outputDirectory: folder });
  const codec = plan.media.codec;
  const file = outputFile(folder, codec);
  await renderExportPlan(plan, file, async ({ progress, ...rest }) => {
    update({ ...rest, ...(progress === undefined ? {} : { progress: progress / 100 }) });
  }).finally(cleanup);
  assertNonEmptyExportBytes((await stat(file)).size);
  return { codec };
};
