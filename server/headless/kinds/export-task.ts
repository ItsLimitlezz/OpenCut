// The rendering of an export. Loads Remotion, so only the worker imports it.
import { stat, writeFile } from 'node:fs/promises';
import type { ProjectDoc } from '../../../src/editor/types.ts';
import { uploadDir } from '../../media-dir.ts';
import type { ExportRequest } from '../../plugins/export-plan.ts';
import { renderExportPlan, setUploadsDirProvider } from '../../plugins/export-rendering.ts';
import { assertNonEmptyExportBytes } from '../../plugins/export-runtime.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import type { JobTask } from '../job-kinds.ts';
import { checkExport } from './export-check-task.ts';
import type { PackageInput } from './export-package.ts';
import { packageTask } from './export-package-task.ts';
import { checkFile, type ExportInput, type ExportResult, isPackage, outputFile, type RenderInput } from './export.ts';

type TaskContext = Parameters<JobTask<ExportInput, ExportResult>>[1];

export const exportTask: JobTask<ExportInput, ExportResult> = async (input, context) => {
  setUploadsDirProvider(uploadDir);
  return isPackageInput(input) ? packageTask(input, context) : render(input, context);
};

const isPackageInput = (input: ExportInput): input is PackageInput => isPackage(input.format);

async function render(input: RenderInput, { folder, update }: TaskContext): Promise<ExportResult> {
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
  if (!input.check) return { codec };
  update({ phase: 'verifying', progress: 0.99 });
  const check = await checkExport(plan, file);
  await writeFile(checkFile(folder), JSON.stringify(check));
  return { codec, check: check.status };
}
