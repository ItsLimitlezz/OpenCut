// Where media comes from besides the picker of the browser: another disk or an address, and a phone. On a server
// both lead somewhere else than on the person's own computer.
import { useEffect, useRef } from 'react';
import type { MediaAsset } from '../editor/types';
import { hostedPage } from '../hosted/hostedMode';
import { PhoneLinkDialog } from '../hosted/PhoneLinkDialog';
import { importFromServer, type ServerSource } from '../hosted/serverImport';
import { ServerImportDialog } from '../hosted/ServerImportDialog';
import { useT } from '../i18n/locale';
import { showAppToast } from '../ui/appToast';
import { MobileUploadDialog } from './MobileUploadDialog';
import type { MobileUploadRecord } from './mobileUploadApi';
import { NetworkImportDialog } from './NetworkImportDialog';
import { directoryImportErrorMessage } from './useMediaPoolFileImport';

export type MediaSource = 'network' | 'phone';

interface MediaSourceDialogsProps {
  readonly open: MediaSource | null;
  readonly onClose: () => void;
  readonly assets: readonly MediaAsset[];
  readonly fps: number;
  /** The folder that is open in the media pool. */
  readonly folderId?: string;
  readonly onCreateFolder: (name: string, parentId?: string) => string;
  readonly onIngestAsset: (asset: MediaAsset, durationFps?: number) => void;
  readonly onImportMobile: (record: MobileUploadRecord) => Promise<void>;
  readonly pickFiles: (files: File[], copy: boolean) => void;
  readonly pickDirectory?: () => void;
  readonly setError: (error: string | null) => void;
}

/** Goes on when the media pool is closed, and then says at the edge of the page how it ended. */
function useServerImport({ assets, fps, folderId, onCreateFolder, onIngestAsset, setError }: MediaSourceDialogsProps) {
  const t = useT();
  const pool = useRef(assets);
  const isShown = useRef(false);
  useEffect(() => { pool.current = assets; });
  useEffect(() => {
    isShown.current = true;
    return () => { isShown.current = false; };
  }, []);
  return async (source: ServerSource) => {
    setError(null);
    const notice = await importFromServer(source, {
      folderId, fps, assets: () => pool.current, createFolder: onCreateFolder, addAsset: onIngestAsset,
    }).catch((error: unknown) => ({ text: directoryImportErrorMessage(error, t), isProblem: true }));
    if (!notice) return;
    if (notice.isProblem && isShown.current) setError(notice.text);
    else showAppToast(notice.text, { error: notice.isProblem });
  };
}

export function MediaSourceDialogs(props: MediaSourceDialogsProps) {
  const { open, onClose, folderId, onImportMobile, pickFiles, pickDirectory } = props;
  const importSource = useServerImport(props);
  if (!open) return null;
  if (open === 'phone') return hostedPage() ? <PhoneLinkDialog onClose={onClose} /> : <MobileUploadDialog onClose={onClose} onImport={onImportMobile} />;
  const link = {
    close: onClose, receive: (file: File) => pickFiles([file], false),
    importRecord: (record: MobileUploadRecord) => onImportMobile({ ...record, folderId }),
  };
  return hostedPage() ? <ServerImportDialog {...link} onImport={(source) => void importSource(source)} />
    : <NetworkImportDialog {...link} pick={(files) => pickFiles(files, true)} directory={pickDirectory} />;
}
