import { useState } from 'react';
import { Icon } from '../components/icons';
import { useT } from '../i18n/locale';
import '../media/mobile-upload.css';
import '../media/network-import.css';
import { useDialogKeyboard } from './dialogKeyboard';
import { FolderPicker } from './FolderPicker';
import { sourceOf, type ServerSource } from './serverImport';

/** For administrators: media that the server gets by itself, from its approved folders or from an address. */
export function ServerImportDialog({ onImport, onClose }: { onImport: (source: ServerSource) => void; onClose: () => void }) {
  const t = useT();
  const dialogRef = useDialogKeyboard(onClose);
  const [choosing, setChoosing] = useState<'files' | 'folder' | null>(null);
  const [url, setUrl] = useState('');
  const start = (source: ServerSource) => {
    onClose();
    onImport(source);
  };
  const picker = { onClose: () => setChoosing(null), action: t('导入') };
  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} className="cc-mobile-upload-dialog cc-hosted-touch" role="dialog" aria-modal="true" aria-label={t('服务器、NAS 与链接')} tabIndex={-1}
        style={{ outline: 'none' }} onClick={(event) => event.stopPropagation()}>
        <header>
          <strong>{t('服务器、NAS 与链接')}</strong>
          <button type="button" onClick={onClose} aria-label={t('关闭')}><Icon name="x" size={18} /></button>
        </header>
        <div className="cc-network-import">
          <p>{t('从服务器上已批准的文件夹导入，例如已挂载的 NAS 或 SMB 共享。素材不会经过此浏览器。')}</p>
          <p>{t('文件留在原处，项目只引用它们。请不要移动、重命名或删除这些文件。')}</p>
          <div>
            <button type="button" onClick={() => setChoosing('files')}>{t('选择多个文件')}</button>
            <button type="button" onClick={() => setChoosing('folder')}>{t('导入文件夹…')}</button>
          </div>
          <form onSubmit={(event) => { event.preventDefault(); if (url.trim()) start({ url: url.trim() }); }}>
            <label htmlFor="cc-server-url">{t('媒体文件直链')}</label>
            <input id="cc-server-url" type="url" placeholder="https://…" autoComplete="off" spellCheck={false} value={url} onChange={(event) => setUrl(event.target.value)} />
            <p>{t('服务器会下载该文件并保存一份。链接必须能从互联网直接打开文件本身。')}</p>
            <button type="submit" disabled={!url.trim()}>{t('下载并导入')}</button>
          </form>
        </div>
      </div>
      {choosing === 'files' && <FolderPicker {...picker} choose="files" title={t('从服务器导入文件')} onChoose={(files) => start(sourceOf(files))} />}
      {choosing === 'folder' && <FolderPicker {...picker} choose="folder" title={t('从服务器导入文件夹')} onChoose={(folder) => start(sourceOf([folder]))} />}
    </div>
  );
}
