import { useEffect } from 'react';
import { Icon } from '../../components/icons';
import { InspectorPanel } from '../../components/InspectorPanel';
import type { EditorWorkspaceViewProps } from '../../editor/EditorWorkspaceView';
import { useT } from '../../i18n/locale';
import { SheetFrame } from './SheetFrame';

interface InspectorSheetProps {
  workspace: EditorWorkspaceViewProps;
  onClose: () => void;
}

export function InspectorSheet({ workspace, onClose }: InspectorSheetProps) {
  const t = useT();
  const { inspectorPanel, previewPanel, timeline } = workspace;
  const { onToggleInspector } = previewPanel;
  const hasSelection = !!previewPanel.selectedItem || !!timeline.selectedCaptions?.length;
  // Left collapsed on the desktop, the inspector would stay empty here with no way to unfold it.
  const collapsed = hasSelection && !inspectorPanel;
  useEffect(() => { if (collapsed) onToggleInspector(); }, [collapsed]); // eslint-disable-line react-hooks/exhaustive-deps
  const selected = inspectorPanel?.selectedItems ?? [];
  const title = inspectorPanel?.selectedCaption ? t('字幕属性')
    : selected.length > 1 ? t('{n} 个片段', { n: selected.length })
      : inspectorPanel?.selectedItem?.name ?? t('属性');
  return (
    <SheetFrame id="inspector" title={title} onClose={onClose}>
      {inspectorPanel ? <InspectorPanel {...inspectorPanel} /> : (
        <div className="hh-empty">
          <Icon name="cursor" size={28} />
          <p>{t('选中时间线上的片段以编辑属性。')}</p>
          <button type="button" className="hh-button" onClick={() => timeline.shortcutApiRef?.current?.selectUnderPlayhead()}>
            {t('选中播放头处的片段')}
          </button>
        </div>
      )}
    </SheetFrame>
  );
}
