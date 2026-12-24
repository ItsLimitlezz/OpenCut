import { useEffect } from 'react';
import type { ExportJobStore } from '../export/backgroundExportStore';
import { t } from '../i18n/locale';
import { showAppToast } from '../ui/appToast';
import { getUiMode } from './uiMode';

/** Says how an export ended that nobody watches. A full screen has no list of downloads that would show it. */
export function useExportNews(exports: ExportJobStore, isWatched: boolean): void {
  useEffect(() => {
    if (isWatched || getUiMode() !== 'handheld') return;
    const ended = () => exports.getSnapshot().jobs.filter(({ progress }) => progress.phase === 'completed' || progress.phase === 'failed');
    const known = new Set(ended().map(({ id }) => id));
    return exports.subscribe(() => {
      for (const { id, error, progress } of ended()) {
        if (known.has(id)) continue;
        known.add(id);
        if (progress.phase === 'failed') showAppToast(`${t('导出失败')}: ${t(error ?? '')}`, { error: true });
        else showAppToast(progress.detail ?? t('导出完成'), { ms: 6000 });
      }
    });
  }, [exports, isWatched]);
}
