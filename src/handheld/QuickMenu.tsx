import { useRef } from 'react';
import { Icon, type IconName } from '../components/icons';
import { mayUseProviders } from '../hosted/availability';
import { useT } from '../i18n/locale';
import { invokeAction } from '../shortcuts/actionRegistry';
import { useFocusScope } from './focus/useFocusScope';
import type { SheetId } from './sheets/sheets';

interface QuickMenuProps {
  canUndo: boolean;
  canRedo: boolean;
  hasSelection: boolean;
  /** Without it, only what a person who looks can use. */
  canEdit: boolean;
  isViewer: boolean;
  onOpenSheet: (sheet: SheetId) => void;
  onClipMenu: () => void;
  onClose: () => void;
}

/** The handful of actions worth two button presses, in the middle of the screen. */
export function QuickMenu({ canUndo, canRedo, hasSelection, canEdit, isViewer, onOpenSheet, onClipMenu, onClose }: QuickMenuProps) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useFocusScope(ref, { active: true, onDismiss: onClose });
  // Never start on Delete, which comes first when there is nothing to undo.
  const start = canUndo && canEdit ? '撤销' : '素材';
  const tile = (icon: IconName, label: string, run: () => void, enabled = true) => (
    <button key={label} type="button" className="hh-tile" disabled={!enabled} data-hh-autofocus={label === start || undefined} onClick={() => { onClose(); run(); }}>
      <Icon name={icon} size={24} /><span>{t(label)}</span>
    </button>
  );
  const action = (id: string, shift = false) => () => {
    invokeAction(id, { shift, alt: false, mod: false }, 'menu');
  };
  return (
    <div className="hh-scrim" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={ref} className="hh-quick" role="dialog" aria-modal="true" aria-label={t('快捷菜单')}>
        {canEdit && <>
          {tile('undo', '撤销', action('undo'), canUndo)}
          {tile('redo', '重做', action('redo'), canRedo)}
          {tile('trash', '删除', action('delete'), hasSelection)}
          {tile('scissors', '波纹删除', action('delete', true), hasSelection)}
          {tile('clipboard', '拷贝', action('copy'), hasSelection)}
          {tile('filePlay', '粘贴', action('paste'))}
          {tile('copy', '复制片段', action('duplicate'), hasSelection)}
          {tile('more', '片段菜单', onClipMenu, hasSelection)}
        </>}
        {tile('film', '素材', () => onOpenSheet('media'))}
        {tile('captions', '字幕', () => onOpenSheet('captions'))}
        {mayUseProviders() && tile('sparkles', 'Agent', () => onOpenSheet('agent'))}
        {!isViewer && tile('download', '导出', () => onOpenSheet('export'))}
      </div>
    </div>
  );
}
