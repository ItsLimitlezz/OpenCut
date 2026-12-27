import { useEffect, useRef, type ReactNode } from 'react';
import { useDialogKeyboard } from '../hosted/dialogKeyboard';
import { useT } from '../i18n/locale';
import { Icon } from '../components/icons';
import { LinkImportForm } from './LinkImportForm';
import { useLinkImport, type LinkImportTargets } from './useLinkImport';
import './mobile-upload.css';
import './network-import.css';

interface Props extends LinkImportTargets {
  /** Files on a drive of this computer. */
  pick?: (files: File[]) => void;
  directory?: () => void;
  /** Where else files come from, on the page of a server. Without this and `pick`, only links are offered. */
  places?: ReactNode;
  title?: string;
}

export function NetworkImportDialog({ close, pick, directory, places, title: named, receive, importRecord }: Props) {
  const t = useT();
  const link = useLinkImport({ receive, importRecord, close });
  const input = useRef<HTMLInputElement>(null);
  // Escape first stops what runs, so that a download is not lost together with the choices that led to it.
  const dialog = useDialogKeyboard(() => (link.canStop ? link.stop() : close()));
  useEffect(() => { if (!pick && !places) dialog.current?.querySelector<HTMLInputElement>('input[type=url]')?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when it opens
  const title = named ?? t(pick ? '链接、NAS、SMB 与云盘' : '从链接导入');
  return <div className="cc-modal-backdrop" onClick={() => { if (!link.isBusy) close(); }}>
    <div ref={dialog} className="cc-mobile-upload-dialog cc-hosted-touch" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(event) => event.stopPropagation()}>
      <header><strong>{title}</strong>
        <button type="button" onClick={close} aria-label={t('关闭')}><Icon name="x" size={18} /></button>
      </header>
      <div className="cc-network-import">
        <LinkImportForm link={link} />
        {places && !link.page && !link.isBusy && <section>{places}</section>}
        {pick && !link.page && <section>
          <p>{t('先在系统中连接 NAS 或 SMB 共享，或将云盘文件同步到本机。然后在文件选择器中找到该位置。')}</p>
          <div>
            <button type="button" disabled={link.isBusy} onClick={() => input.current?.click()}>{t('选择文件')}</button>
            {directory && <button type="button" disabled={link.isBusy} onClick={() => { directory(); close(); }}>{t('导入文件夹…')}</button>}
          </div>
        </section>}
      </div>
    </div>
    {/* Outside the dialog, whose Tab key goes to every input in it. */}
    {pick && <input type="file" hidden multiple ref={input} onClick={(event) => event.stopPropagation()} onChange={event => {
      const files = Array.from(event.target.files ?? []);
      if (files.length) { pick(files); close(); }
    }} />}
  </div>;
}
