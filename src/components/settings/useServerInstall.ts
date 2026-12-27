import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { ServerInstall } from '../../../shared/server-programs';

const INSTALL_POLL_MS = 2_000;

interface ProgramStatusState<Status> {
  readonly status: Status | null;
  readonly loading: boolean;
  readonly error: string | null;
}

/** The button that installs a program on the server, or updates it. Returns what it does. */
export function useServerInstall<Status extends { readonly serverInstall?: ServerInstall }>(
  start: () => Promise<Status>,
  { state, setState, refresh, mounted }: {
    readonly state: ProgramStatusState<Status>;
    readonly setState: Dispatch<SetStateAction<ProgramStatusState<Status>>>;
    readonly refresh: (silent?: boolean) => Promise<unknown>;
    readonly mounted: RefObject<boolean>;
  },
): () => Promise<void> {
  // It goes on when the page is closed, and is found again when somebody opens the page.
  const isInstalling = state.status?.serverInstall?.running === true;
  useEffect(() => {
    if (!isInstalling) return undefined;
    const timer = window.setInterval(() => { void refresh(true); }, INSTALL_POLL_MS);
    return () => window.clearInterval(timer);
  }, [isInstalling, refresh]);
  return useCallback(async (): Promise<void> => {
    setState((current) => ({ ...current, loading: true, error: null }));
    try {
      const status = await start();
      if (mounted.current) setState({ status, loading: false, error: null });
    } catch (error) {
      if (mounted.current) {
        setState((current) => ({ ...current, loading: false, error: error instanceof Error ? error.message : String(error) }));
      }
    }
  }, [mounted, setState, start]);
}
