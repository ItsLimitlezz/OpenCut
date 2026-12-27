// A page with nothing but the keys of agents and what these suggest, in the layout that its address asks for.
// Bundled and driven by server/web/agent-keys.browser.verify.ts.
import { lazy, StrictMode, Suspense, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FocusLayer } from '../handheld/FocusLayer';
import { HandheldRoot } from '../handheld/HandheldRoot';
import { getUiMode, installUiMode } from '../handheld/uiMode';
import { ensureLocaleDict, setLocale } from '../i18n/locale';
import '../index.css';
import { initSkins } from '../skins';
import { HostedSuggestions } from './HostedSuggestions';
import { setActiveSession } from './activeSession';
import type { ProjectSession } from './projectSession';

const HostedAgents = lazy(() => import('./HostedAgents').then((module) => ({ default: module.HostedAgents })));

function Page() {
  const [open, setOpen] = useState(false);
  const isHandheld = getUiMode() === 'handheld';
  const dialog = open && <HostedAgents onClose={() => setOpen(false)} />;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Agents</button>
      <HostedSuggestions projectId="p1" />
      <Suspense fallback={null}>{isHandheld ? dialog && <FocusLayer className="hh-dialogs">{dialog}</FocusLayer> : dialog}</Suspense>
      {isHandheld && <HandheldRoot />}
    </>
  );
}

// An owner with the project open for editing, as far as the suggestions ask about it.
const state = { canEdit: true, isViewer: false, notice: null, conflict: null };
setActiveSession({
  projectId: 'p1', isOwner: true, subscribe: () => () => undefined, getState: () => state,
  flush: async () => true, takeLease: () => ({ projectId: 'p1', clientId: 'window', epoch: 3 }),
} as unknown as ProjectSession);
setLocale('en');
await ensureLocaleDict('en');
initSkins();
installUiMode();
createRoot(document.getElementById('root')!).render(<StrictMode><Page /></StrictMode>);
