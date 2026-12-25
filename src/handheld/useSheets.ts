import { useCallback, useMemo, useRef, useState } from 'react';
import { mayUseProviders } from '../hosted/availability';
import type { LibraryTab } from '../library/LibraryPanel';
import { invokeAction } from '../shortcuts/actionRegistry';
import { isLibrarySheet, neighbourSheet, type SheetId } from './sheets/sheets';

/** The tabs of the library sheet; the other LibraryPanel tabs are sheets of their own. */
export const LIBRARY_TABS = (['资源库', '序列', '技能'] as readonly LibraryTab[]).filter((tab) => tab !== '技能' || mayUseProviders());

const SHEET_OF_TAB: Partial<Record<LibraryTab, SheetId>> = { 我的素材: 'media', 文字稿: 'transcript', 字幕: 'captions' };
const TAB_OF_SHEET: Partial<Record<SheetId, LibraryTab>> = { media: '我的素材', transcript: '文字稿', captions: '字幕' };

export interface Sheets {
  readonly sheet: SheetId | null;
  /** What LibraryPanel shows; kept while it is hidden, so it reopens where it was. */
  readonly libraryTab: LibraryTab;
  /** LibraryPanel mounts on first use and stays, because it owns imports in progress. */
  readonly libraryMounted: boolean;
  readonly setLibraryTab: (tab: LibraryTab) => void;
  readonly open: (sheet: SheetId) => void;
  readonly toggle: (sheet: SheetId) => void;
  readonly step: (direction: 1 | -1) => void;
  readonly close: () => void;
}

/** One sheet at a time. The export dialog keeps its own state and counts as one. */
export function useSheets(closeExport: (() => void) | null): Sheets {
  const [own, setOwn] = useState<SheetId | null>(null);
  const [libraryTab, setTab] = useState<LibraryTab>('我的素材');
  const [libraryMounted, setLibraryMounted] = useState(false);
  const libraryHome = useRef<LibraryTab>('资源库');
  const sheet = closeExport ? 'export' : own;
  const live = useRef({ sheet, closeExport });
  live.current = { sheet, closeExport };

  const open = useCallback((next: SheetId) => {
    if (next === 'export') {
      setOwn(null);
      if (!live.current.closeExport) invokeAction('open-export', undefined, 'toolbar');
      return;
    }
    live.current.closeExport?.();
    if (isLibrarySheet(next)) {
      setLibraryMounted(true);
      setTab(TAB_OF_SHEET[next] ?? libraryHome.current);
    }
    setOwn(next);
  }, []);
  const close = useCallback(() => {
    live.current.closeExport?.();
    setOwn(null);
  }, []);

  // Stable functions: the panels that take them render only when their own content changes.
  const steps = useMemo(() => ({
    // The panel changes tab by itself too, for example to the captions after an SRT import.
    setLibraryTab: (tab: LibraryTab) => {
      const target = SHEET_OF_TAB[tab];
      if (!target) libraryHome.current = tab;
      open(target ?? 'library');
    },
    toggle: (next: SheetId) => { if (live.current.sheet === next) close(); else open(next); },
    step: (direction: 1 | -1) => open(neighbourSheet(live.current.sheet, direction)),
  }), [open, close]);
  return { sheet, libraryTab, libraryMounted, open, close, ...steps };
}
