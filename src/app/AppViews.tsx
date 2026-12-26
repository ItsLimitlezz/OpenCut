import { lazy, Suspense, useEffect, useState } from 'react';
import { Dashboard } from '../components/Dashboard';
import type { ProjectDoc } from '../editor/types';
import { HostedListNotes, HostedProjectNotes } from '../hosted/HostedNotes';
import { hostedPage } from '../hosted/hostedMode';
import { reported } from '../hosted/reported';
import { useHostedProject } from '../hosted/useHostedProjectSession';
import { useT } from '../i18n/locale';
import { loadProjectForEditing, renameProject } from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import { theme } from '../theme';
import { emptyProjectDoc, navigateTo, type AppRoute } from './appShell';
import { editorAccess } from './editorAccess';
import { EditorErrorBoundary, SecureContextRequiredView } from './EditorGuards';
import { useDashboardActions } from './useDashboardActions';

const Editor = lazy(() => import('../Editor'));

export function AppSplash({ text }: { text: string }) {
  return (
    <div style={{
      height: '100vh', display: 'grid', placeItems: 'center', background: theme.bg,
      color: theme.textDim, fontFamily: '"Hanken Grotesk", system-ui, sans-serif', fontSize: 13,
    }}>
      {text}
    </div>
  );
}

interface EditorLoaderProps {
  meta: ProjectMeta;
  onHome: () => void;
  onRename: (name: string) => void;
  refresh: () => Promise<void>;
}

type EditorLoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; doc: ProjectDoc; name?: string }
  | { kind: 'unreadable' }
  /** A server says why. */
  | { kind: 'failed'; message: string };

function useLocalProject(projectId: string, attempt: number): EditorLoadState {
  const [load, setLoad] = useState<EditorLoadState>({ kind: 'loading' });
  useEffect(() => {
    let alive = true;
    setLoad({ kind: 'loading' });
    void loadProjectForEditing(projectId).then((result) => {
      if (!alive) return;
      // "missing" opens a legitimately empty project; "unreadable" must block
      // the editor — opening it empty would let autosave overwrite real data.
      if (result.status === 'ok') setLoad({ kind: 'ready', doc: result.doc });
      else if (result.status === 'missing') setLoad({ kind: 'ready', doc: emptyProjectDoc() });
      else setLoad({ kind: 'unreadable' });
    });
    return () => { alive = false; };
  }, [projectId, attempt]);
  return load;
}

const useProjectDocument = hostedPage() ? useHostedProject : useLocalProject;

function EditorLoader({ meta, onHome, onRename, refresh }: EditorLoaderProps) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);
  const load = useProjectDocument(meta.id, attempt);
  if (load.kind === 'loading') return <AppSplash text={t('加载工程…')} />;
  if (load.kind === 'unreadable' || load.kind === 'failed') {
    return (
      <div style={{
        height: '100vh', display: 'grid', placeItems: 'center', background: theme.bg,
        fontFamily: '"Hanken Grotesk", system-ui, sans-serif',
      }}>
        <div style={{ display: 'grid', gap: 10, justifyItems: 'center', maxWidth: 420, textAlign: 'center' }}>
          <b style={{ color: theme.text, fontSize: 14 }}>{load.kind === 'failed' ? t('无法打开工程') : t('工程数据暂时无法读取')}</b>
          <span style={{ color: theme.textDim, fontSize: 12.5, lineHeight: 1.6 }}>
            {load.kind === 'failed' ? load.message : t('为避免覆盖已保存的内容，已停止打开该工程。数据仍保留在本机存储中，可稍后重试。')}
          </span>
          <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
            <button
              type="button"
              onClick={() => setAttempt((n) => n + 1)}
              style={{
                padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`,
                background: theme.accent, color: theme.bg, fontSize: 12.5, cursor: 'pointer',
              }}
            >
              {t('重试')}
            </button>
            <button
              type="button"
              onClick={onHome}
              style={{
                padding: '6px 14px', borderRadius: 6, border: `0.5px solid ${theme.border}`,
                background: 'transparent', color: theme.text, fontSize: 12.5, cursor: 'pointer',
              }}
            >
              {t('返回工程列表')}
            </button>
          </div>
        </div>
      </div>
    );
  }
  const project = meta.name ? meta : { ...meta, name: load.name ?? '' };
  return (
    <EditorErrorBoundary translate={t} onHome={onHome}>
      <Suspense fallback={<AppSplash text={t('加载编辑器…')} />}>
        <Editor initial={load.doc} project={project} onHome={onHome} onRename={onRename} />
      </Suspense>
      {hostedPage() && <HostedProjectNotes projectName={project.name} refresh={refresh} />}
    </EditorErrorBoundary>
  );
}

interface EditorRouteProps {
  route: Extract<AppRoute, { name: 'editor' }>;
  projects: ProjectMeta[];
  refresh: () => Promise<void>;
}

export function EditorRoute({ route, projects, refresh }: EditorRouteProps) {
  const t = useT();
  const listed = projects.find((project) => project.id === route.id);
  // A server may have shared it a moment ago, and only this browser may still have changes to it.
  const meta = listed ?? (hostedPage() ? { id: route.id, name: '', updatedAt: 0 } : undefined);
  if (!meta) {
    navigateTo('#/');
    return <AppSplash text={t('工程不存在，返回…')} />;
  }
  // Decide before the editor chunk is requested: outside a secure context it cannot run.
  const access = editorAccess(window.isSecureContext, window.location.origin);
  if (access.kind === 'insecure-context') {
    return <SecureContextRequiredView origin={access.origin} translate={t} onHome={() => navigateTo('#/')} />;
  }
  return (
    <EditorLoader
      key={meta.id}
      meta={meta}
      onHome={() => navigateTo('#/')}
      onRename={async (name) => { if (await reported(renameProject(meta.id, name))) refresh(); }}
      refresh={refresh}
    />
  );
}

export function DashboardRoute({
  projects,
  refresh,
  problem,
}: {
  projects: ProjectMeta[];
  refresh: () => Promise<void>;
  problem?: string;
}) {
  const actions = useDashboardActions(refresh);
  return (
    <>
      <Dashboard projects={projects} {...actions} />
      {hostedPage() && <HostedListNotes problem={problem} />}
    </>
  );
}
