import { useState } from 'react';
import { useT } from '../i18n/locale';
import { NetworkImportDialog } from '../media/NetworkImportDialog';
import type { LinkImportTargets } from '../media/useLinkImport';
import { FolderPicker } from './FolderPicker';
import { sourceOf, type ServerSource } from './serverImport';

/** For administrators: media that the server gets by itself, from a link or from its approved folders. */
export function ServerImportDialog({ onImport, ...link }: LinkImportTargets & { onImport: (source: ServerSource) => void }) {
  const t = useT();
  const [choosing, setChoosing] = useState<'files' | 'folder' | null>(null);
  const start = (source: ServerSource) => {
    link.close();
    onImport(source);
  };
  const picker = { onClose: () => setChoosing(null), action: t('导入') };
  return (
    <>
      <NetworkImportDialog {...link} title={t('服务器、NAS 与链接')} places={(
        <>
          <p>{t('从服务器上已批准的文件夹导入，例如已挂载的 NAS 或 SMB 共享。素材不会经过此浏览器。')}</p>
          <p>{t('文件留在原处，项目只引用它们。请不要移动、重命名或删除这些文件。')}</p>
          <div>
            <button type="button" onClick={() => setChoosing('files')}>{t('选择多个文件')}</button>
            <button type="button" onClick={() => setChoosing('folder')}>{t('导入文件夹…')}</button>
          </div>
        </>
      )} />
      {choosing === 'files' && <FolderPicker {...picker} choose="files" title={t('从服务器导入文件')} onChoose={(files) => start(sourceOf(files))} />}
      {choosing === 'folder' && <FolderPicker {...picker} choose="folder" title={t('从服务器导入文件夹')} onChoose={(folder) => start(sourceOf([folder]))} />}
    </>
  );
}
