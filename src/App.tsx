
import { lazy, Suspense, type ReactNode } from 'react';
import { getUiMode } from './handheld/uiMode';
import { useT } from './i18n/locale';
import {
  useAgentBackendSync,
  useAppRoute,
  useProjects,
} from './app/appShell';
import { AppSplash, DashboardRoute, EditorRoute } from './app/AppViews';
import { ServerConnection } from './connect/ServerConnection';
import { useInferenceWarmup } from './hooks/useInferenceWarmup';
import { useUiScaleShortcuts } from './hooks/useUiScaleShortcuts';

const HandheldRoot = lazy(() => import('./handheld/HandheldRoot').then((module) => ({ default: module.HandheldRoot })));

export default function App() {
  const t = useT();
  const route = useAppRoute();
  useAgentBackendSync();
  // No warmup where the editor can't open (insecure context, see editorAccess).
  useInferenceWarmup(route.name === 'editor' && window.isSecureContext);
  useUiScaleShortcuts();
  const { projects, refresh, problem } = useProjects();

  let screen: ReactNode;
  if (!projects) screen = <AppSplash text={problem ?? t('加载中…')} />;
  else if (route.name === 'editor') screen = <EditorRoute route={route} projects={projects} refresh={refresh} />;
  else screen = <DashboardRoute projects={projects} refresh={refresh} problem={problem} />;
  return (
    <>
      {screen}
      {/* Only the desktop app opens servers in windows of their own. */}
      {window.openChatCutDesktop && <ServerConnection />}
      {getUiMode() === 'handheld' && <Suspense fallback={null}><HandheldRoot /></Suspense>}
    </>
  );
}
