// A page with nothing but the picker of folders, in the layout that its address asks for. Bundled and driven by
// server/web/folder-picker.browser.verify.ts.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HandheldRoot } from '../handheld/HandheldRoot';
import { getUiMode, installUiMode } from '../handheld/uiMode';
import { ensureLocaleDict, setLocale } from '../i18n/locale';
import '../index.css';
import { initSkins } from '../skins';
import { FolderPicker } from './FolderPicker';

declare global { interface Window { chosen: unknown } }

function Page() {
  const [open, setOpen] = useState<'folder' | 'files' | 'writable' | null>(null);
  const props = { onClose: () => setOpen(null), onChoose: (value: unknown) => { window.chosen = value; setOpen(null); } };
  return (
    <>
      {(['folder', 'files', 'writable'] as const).map((what) => <button key={what} type="button" onClick={() => setOpen(what)}>{`Open ${what}`}</button>)}
      {open === 'files' && <FolderPicker {...props} choose="files" title="Media" action="Add" />}
      {open === 'folder' && <FolderPicker {...props} choose="folder" title="Folder" />}
      {open === 'writable' && <FolderPicker {...props} choose="folder" needsWriting title="Folder" />}
      {getUiMode() === 'handheld' && <HandheldRoot />}
    </>
  );
}

setLocale('en');
await ensureLocaleDict('en');
initSkins();
installUiMode();
createRoot(document.getElementById('root')!).render(<Page />);
