// The project list of a server. It is read again whenever the person returns to it, because others change it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n/locale';
import { listProjects } from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import { goToLogin } from './leaving';
import { codeOf, isTemporary, messageOf, retryAfter } from './retry';

const isEditing = (): boolean => window.location.hash.startsWith('#/editor/');

export function useHostedProjects(): {
  projects: ProjectMeta[] | null;
  refresh: () => Promise<void>;
  /** Why the list is missing or old. */
  problem?: string;
} {
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [problem, setProblem] = useState<string>();
  const failures = useRef(0);
  const refresh = useCallback(async () => {
    try {
      setProjects(await listProjects());
      failures.current = 0;
      setProblem(undefined);
    } catch (error) {
      failures.current += 1;
      // While a project is open, its own notice says so, and nothing there may be interrupted.
      if (codeOf(error) === 'unauthenticated' && !isEditing()) await goToLogin();
      else setProblem(isTemporary(codeOf(error)) ? t('服务器没有响应，正在重试…') : messageOf(error));
    }
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let alive = true;
    const look = async (): Promise<void> => {
      clearTimeout(timer);
      await refresh();
      if (alive && failures.current) timer = setTimeout(() => void look(), retryAfter(failures.current));
    };
    const returned = () => { if (!isEditing()) void look(); };
    void look();
    window.addEventListener('hashchange', returned);
    window.addEventListener('focus', returned);
    window.addEventListener('online', returned);
    return () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('hashchange', returned);
      window.removeEventListener('focus', returned);
      window.removeEventListener('online', returned);
    };
  }, [refresh]);
  return { projects, refresh, problem };
}
