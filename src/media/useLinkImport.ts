import { useEffect, useRef, useState } from 'react';
import type { LinkPreview, LinkProgress, LinkQuality, LinkToolStatus } from '../../shared/link-import';
import { onOwnMachine } from '../hosted/availability';
import { showAppToast } from '../ui/appToast';
import { downloadCloudMedia } from './cloudMedia';
import {
  importLink, inspectLink, LinkImportFailure, linkProblemText, linkToolStatus, looksLikeMediaFile, recordOfLink, updateLinkTool,
} from './linkImport';
import type { MobileUploadRecord } from './mobileUploadApi';

export type PagePreview = Extract<LinkPreview, { kind: 'page' }>;
export type LinkStep = 'idle' | 'browser' | 'look' | 'download' | 'store' | 'update';

export interface LinkImportTargets {
  /** A file that the browser has fetched. */
  readonly receive: (file: File) => void;
  /** A file that is in the library of the server already. */
  readonly importRecord: (record: MobileUploadRecord) => Promise<void>;
  readonly close: () => void;
}

/**
 * The steps from a link to an asset. On the person's own computer the browser fetches links to media files by
 * itself, so that a signed address goes nowhere else. The page of a video, and every link on the page of a
 * server, go to /api/import-url.
 */
export function useLinkImport({ receive, importRecord, close }: LinkImportTargets) {
  const [step, setStep] = useState<LinkStep>('idle');
  const [progress, setProgress] = useState<LinkProgress | null>(null);
  const [page, setPage] = useState<{ readonly url: string; readonly preview: PagePreview } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tool, setTool] = useState<LinkToolStatus | null>(null);
  const [updated, setUpdated] = useState<'new' | 'same' | null>(null);
  const active = useRef<AbortController | null>(null);
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => { isOpen.current = false; active.current?.abort(); };
  }, []);
  // Without it the dialog only lacks the line about yt-dlp.
  useEffect(() => { void linkToolStatus().then(setTool, () => undefined); }, []);

  /** One at a time. An error ends up in the dialog, unless the person stopped it. */
  const run = async (first: LinkStep, work: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return;
    const controller = active.current = new AbortController();
    setStep(first);
    setProgress(null);
    setError(null);
    setUpdated(null);
    try {
      await work(controller.signal);
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setStep('idle');
      }
    }
  };

  const fetchHere = async (url: string, signal: AbortSignal): Promise<boolean> => {
    if (!onOwnMachine()) return false;
    try {
      const file = await downloadCloudMedia(url, signal);
      signal.throwIfAborted();
      receive(file);
      return true;
    } catch {
      signal.throwIfAborted();
      if (looksLikeMediaFile(url)) throw new LinkImportFailure('', 'browser');
      return false;
    }
  };
  const store = async (url: string, quality: LinkQuality | undefined, signal: AbortSignal) => {
    setStep('download');
    const imported = await importLink(url, quality, signal, setProgress);
    setStep('store');
    setProgress(null);
    // A conversion can take minutes. It goes on when the dialog is closed, so an error then needs another place.
    await importRecord(recordOfLink(imported)).catch((reason: unknown) => {
      if (isOpen.current) throw reason;
      showAppToast(linkProblemText(reason), { error: true });
    });
    if (isOpen.current) close();
  };

  return {
    step, progress, page, error, tool, updated,
    isBusy: step !== 'idle',
    /** Afterwards the file is in the library, and stopping would only lose it. */
    canStop: step !== 'idle' && step !== 'store',
    look: (link: string) => run('browser', async (signal) => {
      const url = link.trim();
      if (await fetchHere(url, signal)) return close();
      setStep('look');
      const preview = await inspectLink(url, signal, setProgress);
      if (preview.kind === 'page') return setPage({ url, preview });
      await store(url, undefined, signal);
    }),
    download: (quality: LinkQuality) => run('download', (signal) => store(page!.url, quality, signal)),
    update: () => run('update', async (signal) => {
      const { updated: isNew, version, source, canUpdate } = await updateLinkTool(signal, setProgress);
      setTool({ version, source, canUpdate });
      setUpdated(isNew ? 'new' : 'same');
    }),
    /** At once, so that the button B of a controller sees that it did something and leaves the dialog open. */
    stop: () => {
      active.current?.abort();
      active.current = null;
      setStep('idle');
    },
    back: () => { setPage(null); setError(null); },
  };
}
