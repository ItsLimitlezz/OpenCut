import { memo, type ComponentProps } from 'react';
import { Icon } from '../../components/icons';
import { useSessionState } from '../../hosted/useHostedProjectSession';
import { useT } from '../../i18n/locale';
import { LibraryPanel } from '../../library/LibraryPanel';
import { LIBRARY_TABS, type Sheets } from '../useSheets';
import { SheetFrame } from './SheetFrame';
import { isLibrarySheet } from './sheets';

/** Stays mounted out of sight, so it must not render with every panel that opens. */
const Library = memo(LibraryPanel);
const TITLES: Record<string, string> = { 我的素材: '素材', 文字稿: '文字稿', 字幕: '字幕' };

/** The media panel has the input, and shows the progress. */
const uploadFiles = () => document.querySelector<HTMLInputElement>('.hh-sheet [data-media-upload]')?.click();

interface LibrarySheetProps {
  panel: ComponentProps<typeof LibraryPanel>;
  sheets: Sheets;
  /** Opens the file browser. Without it, on the page of a server, files come from the system's picker. */
  onBrowseFiles?: () => void;
}

/** Media, transcript, captions and library are four doors into the one LibraryPanel. */
export function LibrarySheet({ panel, sheets, onBrowseFiles }: LibrarySheetProps) {
  const t = useT();
  const { sheet, libraryTab } = sheets;
  const { canEdit } = useSessionState();
  const inLibrary = LIBRARY_TABS.some((tab) => tab === libraryTab);
  const actions = inLibrary ? (
    <div className="hh-segments">
      {LIBRARY_TABS.map((tab) => (
        <button key={tab} type="button" aria-pressed={tab === libraryTab} onClick={() => sheets.setLibraryTab(tab)}>{t(tab)}</button>
      ))}
    </div>
  ) : libraryTab === '我的素材' && canEdit && (
    <button type="button" className="hh-button hh-primary" onClick={onBrowseFiles ?? uploadFiles}>
      <Icon name={onBrowseFiles ? 'folder' : 'upload'} size={18} />{t(onBrowseFiles ? '浏览文件' : '上传素材')}
    </button>
  );
  return (
    <SheetFrame id={inLibrary ? 'library' : sheet ?? 'media'} title={t(inLibrary ? '资源库' : TITLES[libraryTab]!)}
      open={isLibrarySheet(sheet)} actions={actions} onClose={sheets.close}>
      <Library {...panel} mainTab={libraryTab} onMainTabChange={sheets.setLibraryTab} onBrowseFiles={onBrowseFiles} />
    </SheetFrame>
  );
}
