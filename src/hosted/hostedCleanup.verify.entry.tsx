// A page with nothing but the trash and the cleanup of a server, in the layout that its address asks for. Bundled
// and driven by server/web/trash.browser.verify.ts.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HandheldRoot } from '../handheld/HandheldRoot';
import { getUiMode, installUiMode } from '../handheld/uiMode';
import { ensureLocaleDict, setLocale } from '../i18n/locale';
import '../index.css';
import { MediaCleanupDialog } from '../media/MediaCleanupDialog';
import { initSkins } from '../skins';
import { callOperation } from './headlessClient';
import { HostedTrash } from './HostedTrash';

function Page() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open cleanup</button>
      <HostedTrash style={{}} onRestore={async (projectId) => { await callOperation('update_project', { projectId, trashed: false }); }} />
      {open && <MediaCleanupDialog onClose={() => setOpen(false)} />}
      {getUiMode() === 'handheld' && <HandheldRoot />}
    </>
  );
}

setLocale('en');
await ensureLocaleDict('en');
initSkins();
installUiMode();
createRoot(document.getElementById('root')!).render(<Page />);
