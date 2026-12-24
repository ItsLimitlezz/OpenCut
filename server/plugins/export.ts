import type { Plugin } from 'vite';
import {
  cleanupStaleExportFiles,
  EXPORT_JOB_RETENTION_MS,
  exportJobResultName,
  retainUnresolvedExportRecovery,
  unlinkWithRetry,
} from './export-runtime.ts';
import {
  registerGenerationCleanupPolicy,
  registerGenerationRetentionGuard,
} from './generation-jobs.ts';
import { resolveUploadFile, uploadDir } from '../media-dir.ts';
import { setUploadsDirProvider } from './export-rendering.ts';
import {
  registerRenderClipRoute,
  registerRenderStillRoute,
} from './export-render-routes.ts';
import {
  registerExportJobRoute,
  registerExportRoute,
} from './export-job-routes.ts';

export { EXPORT_FPS_OPTIONS, EXPORT_RESOLUTIONS, exportScale, validateVideoParams } from './export-plan.ts';
export type { ExportResolution } from './export-plan.ts';

/** What startExportJob relies on, for the plugin and for a service that does not mount it. */
export function prepareServerExports(): void {
  setUploadsDirProvider(uploadDir);
  registerGenerationCleanupPolicy('server-export', async (result) => {
    const name = exportJobResultName(result.path, result.assetId);
    if (!name) throw new Error(`refusing to clean invalid server export result ${result.path}`);
    const file = resolveUploadFile(name);
    if (file) await unlinkWithRetry(file);
  });
  registerGenerationRetentionGuard('server-export', retainUnresolvedExportRecovery);
}

export function exportPlugin(): Plugin {
  prepareServerExports();
  return {
    name: 'openchatcut-export',
    configureServer(server) {
      const cleanStaleExports = () => cleanupStaleExportFiles(uploadDir(), {
          shouldRetain: retainUnresolvedExportRecovery,
          onError: (path, error) => server.config.logger.warn(
            `[export] failed to clean stale artifact ${path}: ${error instanceof Error ? error.message : String(error)}`,
          ),
        }).then((removed) => {
          if (removed > 0) server.config.logger.info(`[export] removed ${removed} stale export artifact(s)`);
        }).catch((error) => {
          server.config.logger.warn(`[export] stale artifact scan failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      void cleanStaleExports();
      const cleanupTimer = setInterval(() => { void cleanStaleExports(); }, EXPORT_JOB_RETENTION_MS);
      cleanupTimer.unref?.();
      server.httpServer?.once('close', () => clearInterval(cleanupTimer));

      registerRenderStillRoute(server);
      registerRenderClipRoute(server);
      registerExportJobRoute(server);
      registerExportRoute(server);
    },
  };
}
