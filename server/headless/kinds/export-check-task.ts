// The work of export-check.ts, in the worker of the export.
import { frameMime } from '../../../shared/observation-grid.ts';
import { MAX_EXPORT_QA_ATTEMPTS } from '../../../src/export/autoQa.ts';
import { qaRequest } from '../../../src/export/exportQaOperation.ts';
import { captionLayoutQaIssues, mergeExportQaIssues } from '../../../src/export/quality.ts';
import type { ExportPlan } from '../../plugins/export-plan.ts';
import { analyzeExportFile } from '../../plugins/export-qa.ts';
import { exportOutputSize } from '../../plugins/export-runtime.ts';
import type { ExportCheck } from './export-check.ts';
import { publicMessage } from './export.ts';

/** Never throws: the video is finished, whatever becomes of its check. */
export async function checkExport(plan: ExportPlan, file: string): Promise<ExportCheck> {
  const { state } = plan;
  const { src: _src, ...expected } = qaRequest(state, {
    path: '',
    durationSeconds: plan.durationSeconds,
    ...exportOutputSize(state, plan.scale),
    sourceStartSeconds: (plan.frameRange?.[0] ?? 0) / state.fps,
  }, plan.retimeFps ?? state.fps);
  for (let attempts = 1; ; attempts += 1) {
    try {
      const { report: found, evidence: { base64 } } = await analyzeExportFile(file, expected);
      const report = mergeExportQaIssues(found, captionLayoutQaIssues(state));
      return {
        status: report.issues.length ? 'issues' : 'passed',
        attempts,
        report,
        ...(base64 ? { evidence: { mediaType: frameMime(base64), base64 } } : {}),
      };
    } catch (error) {
      if (attempts < MAX_EXPORT_QA_ATTEMPTS) continue;
      console.error('[headless] could not check an export:', error);
      return { status: 'error', attempts, message: publicMessage(error instanceof Error ? error : { message: String(error) }) };
    }
  }
}
