import { useState } from 'react';
import type { MediaAsset } from '../editor/types';
import { useT } from '../i18n/locale';
import { errorText } from '../i18n/message';
import { onOwnMachine } from '../hosted/availability';
import { startHostedGraphic } from '../hosted/hostedExport';
import { showAppToast } from '../ui/appToast';
import { exportMediaAsset } from './assetExport';

interface AssetExportButtonProps {
  asset: MediaAsset;
  fps: number;
  onError: (message: string) => void;
  onComplete?: () => void;
}

export function AssetExportButton({ asset, fps, onError, onComplete }: AssetExportButtonProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const label = asset.kind === 'motion-graphic' ? t('导出透明 MOV') : t('下载原文件');
  const run = async () => {
    setBusy(true);
    onError('');
    try {
      if (asset.kind === 'motion-graphic' && !onOwnMachine()) {
        startHostedGraphic({ assetId: asset.id }, asset.name, t);
        showAppToast(t('服务器正在渲染，完成后会自动下载。进度显示在“导出”窗口中。'));
      } else {
        await exportMediaAsset(asset, fps);
      }
      onComplete?.();
    } catch (error) {
      onError(t('素材导出失败：{message}', { message: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" disabled={busy} title={label} aria-label={`${label}${t('：')}${asset.name}`}
      onClick={(event) => { event.stopPropagation(); void run(); }}>
      {busy ? t('导出中…') : label}
    </button>
  );
}
