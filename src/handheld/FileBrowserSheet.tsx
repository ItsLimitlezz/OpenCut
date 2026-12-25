import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import type { AgentLocalMediaEntry, AgentLocalMediaResult } from '../../shared/agent-local-media';
import type { AgentContext } from '../agent/context';
import { execAgentPathImportTool } from '../agent/tools/agent-path-import-tools';
import { Icon, type IconName } from '../components/icons';
import type { MediaAsset } from '../editor/types';
import { useT } from '../i18n/locale';
import type { LibraryPanel } from '../library/LibraryPanel';
import { showAppToast } from '../ui/appToast';
import { promptDialog } from './dialogs/dialogs';
import { useFocusScope } from './focus/useFocusScope';
import type { FilePick } from './fileInputs';
import { arrangeEntries, browseProblem, formatSize, parentPath, pathCrumbs, type FileKind } from './sheets/fileBrowserModel';

const LAST_FOLDER_KEY = 'cc.handheldFolder';
const PAGE = 200;
/** One import call takes this many files. */
const IMPORT_LIMIT = 100;

const KINDS: readonly [FileKind, string][] = [['all', '全部'], ['video', '视频'], ['audio', '音频'], ['image', '图片']];
const ICONS: Record<AgentLocalMediaEntry['kind'], IconName> = {
  directory: 'folder', video: 'film', audio: 'music', image: 'image', gif: 'image', svg: 'image',
};

interface FileBrowserSheetProps {
  ctx: AgentContext;
  panel: Pick<ComponentProps<typeof LibraryPanel>, 'onAddMediaItem' | 'onImportMedia'>;
  /** Choosing for a file input somewhere in the editor, instead of importing. */
  pick?: FilePick | null;
  onClose: () => void;
}

interface Listing {
  readonly path: string | null;
  readonly entries: readonly AgentLocalMediaEntry[];
  readonly nextOffset: number | null;
  readonly problem: { readonly code?: unknown; readonly message: string } | null;
}
interface Place { readonly path?: string; readonly query: string }

function lastFolder(): string | undefined {
  try { return localStorage.getItem(LAST_FOLDER_KEY) ?? undefined; } catch { return undefined; }
}

/** Folder listing for a place; asking for another place drops answers still on their way. */
function useListing(ctx: AgentContext, kind: FileKind) {
  const [place, setPlace] = useState<Place>(() => ({ path: lastFolder(), query: '' }));
  const [listing, setListing] = useState<Listing>({ path: null, entries: [], nextOffset: null, problem: null });
  const [loading, setLoading] = useState(true);
  const ticket = useRef(0);
  // A search looks through every folder below, so there the kind has to narrow it at the source.
  const searchKind = place.query && kind !== 'all' ? kind : undefined;

  const load = useCallback(async (offset: number) => {
    const mine = ++ticket.current;
    setLoading(true);
    const args = {
      limit: PAGE, offset,
      ...(place.path ? { path: place.path } : {}),
      ...(place.query ? { query: place.query, recursive: true } : {}),
      ...(searchKind ? { kind: searchKind } : {}),
    };
    const result = await execAgentPathImportTool('browse_local_media', args, ctx) as Partial<AgentLocalMediaResult> & { error?: string; code?: unknown };
    if (mine !== ticket.current) return;
    setLoading(false);
    if (result.error !== undefined || !result.entries) {
      // The remembered folder may be on a card that is gone; start over instead of getting stuck there.
      if (place.path && place.path === lastFolder()) {
        localStorage.removeItem(LAST_FOLDER_KEY);
        setPlace({ query: '' });
        return;
      }
      // The path stays at the last folder that opened, or there would be no way back from one that is not allowed.
      setListing((current) => ({ ...current, entries: [], nextOffset: null, problem: { code: result.code, message: result.error ?? '' } }));
      return;
    }
    const { path = null, entries, nextOffset = null } = result;
    setListing((current) => ({ path, entries: offset ? [...current.entries, ...entries] : entries, nextOffset, problem: null }));
    if (path && !place.query) try { localStorage.setItem(LAST_FOLDER_KEY, path); } catch { /* private mode: not remembered */ }
  }, [ctx, place, searchKind]);

  useEffect(() => { void load(0); }, [load]);
  return { place, setPlace, listing, loading, loadMore: () => load(listing.nextOffset ?? 0) };
}

interface ImportedAsset { id: string; name: string }

/** Import in batches the tool accepts; one bad file must not lose the rest. */
async function importPaths(paths: readonly string[], ctx: AgentContext) {
  const imported: ImportedAsset[] = [];
  let duplicates = 0;
  let problem: string | null = null;
  for (let index = 0; index < paths.length; index += IMPORT_LIMIT) {
    const result = await execAgentPathImportTool('import_assets', { paths: paths.slice(index, index + IMPORT_LIMIT) }, ctx);
    imported.push(...(result.imported as ImportedAsset[] | undefined) ?? []);
    duplicates += Number(result.duplicateCount ?? 0);
    const errors = result.errors as { error: string }[] | undefined;
    problem ??= (result.error as string | undefined) ?? errors?.[0]?.error ?? null;
  }
  return { imported, duplicates, problem };
}

/** The project shows an import one render later, so give it a moment to arrive. */
async function landedAssets(ids: readonly string[], ctx: AgentContext): Promise<MediaAsset[]> {
  for (let attempt = 0; ; attempt += 1) {
    const assets = ctx.getDoc().assets;
    const found = ids.flatMap((id) => assets.find((asset) => asset.id === id) ?? []);
    if (found.length === ids.length || attempt === 50) return found;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

export function FileBrowserSheet({ ctx, panel, pick, onClose }: FileBrowserSheetProps) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const crumbsRef = useRef<HTMLElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<FileKind>(pick?.kinds.length === 1 ? pick.kinds[0]! : 'all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const { place, setPlace, listing, loading, loadMore } = useListing(ctx, kind);
  useFocusScope(ref, { active: true, onDismiss: onClose });

  const goTo = (path: string) => { setQuery(''); setPlace({ path, query: '' }); };
  useEffect(() => {
    if (query === place.query) return undefined;
    const timer = setTimeout(() => setPlace((current) => ({ path: listing.path ?? current.path, query })), 300);
    return () => clearTimeout(timer);
  }, [query, place.query, listing.path, setPlace]);

  const entries = arrangeEntries(listing.entries, kind);
  const files = entries.filter((entry) => entry.kind !== 'directory');
  const allSelected = files.length > 0 && files.every((entry) => selected.has(entry.path));
  const parent = listing.path && parentPath(listing.path);
  // A deep path is wider than the bar; the folder you are in is the end that matters.
  useEffect(() => { crumbsRef.current?.scrollTo({ left: crumbsRef.current.scrollWidth }); }, [listing.path]);
  // The button that opened this folder is gone; the controller goes on with the first entry.
  useEffect(() => { gridRef.current?.querySelector('button')?.focus(); }, [listing.path]);
  const toggle = (path: string) => setSelected((current) => {
    const next = new Set(pick && !pick.multiple && !current.has(path) ? [] : current);
    if (!next.delete(path)) next.add(path);
    return next;
  });
  const toggleAll = () => setSelected((current) => {
    const next = new Set(current);
    for (const { path } of files) if (allSelected) next.delete(path); else next.add(path);
    return next;
  });

  const finish = (count: number, duplicates: number, problem: string | null) => {
    if (problem) showAppToast(t('有文件没有导入：{reason}', { reason: t(problem) }), { error: true });
    else if (count) showAppToast(t('已导入 {n} 个文件', { n: count }));
    else if (duplicates) showAppToast(t('这些文件已经在素材库里了'));
    if (count || (duplicates && !problem)) onClose();
  };
  const runImport = async (addToTimeline: boolean) => {
    setImporting(true);
    try {
      const { imported, duplicates, problem } = await importPaths([...selected], ctx);
      if (addToTimeline) {
        for (const asset of await landedAssets(imported.map(({ id }) => id), ctx)) panel.onAddMediaItem(asset);
      }
      finish(imported.length, duplicates, problem);
    } finally {
      setImporting(false);
    }
  };
  const givePicked = async () => {
    setImporting(true);
    try {
      await pick?.give([...selected], ctx);
      onClose();
    } catch (error) {
      showAppToast(t(error instanceof Error ? error.message : String(error)), { error: true });
      setImporting(false);
    }
  };
  const openSystemPicker = () => {
    if (!pick) return pickerRef.current?.click();
    onClose();
    pick.useSystemPicker();
  };
  const importPicked = async (picked: FileList | null) => {
    if (!picked?.length) return;
    setImporting(true);
    let count = 0;
    let problem: string | null = null;
    for (const file of Array.from(picked)) {
      try {
        await panel.onImportMedia(file);
        count += 1;
      } catch (error) {
        problem ??= error instanceof Error ? error.message : String(error);
      }
    }
    setImporting(false);
    finish(count, 0, problem);
  };

  return (
    <section ref={ref} className="hh-sheet hh-files" data-pick={!!pick || undefined} role="dialog" aria-modal="true" aria-label={t('浏览文件')}>
      <header className="hh-sheet-head">
        <button type="button" className="hh-icon-button" aria-label={t('上一级文件夹')} disabled={!parent} onClick={() => parent && goTo(parent)}><Icon name="arrowUp" size={20} /></button>
        <nav ref={crumbsRef} className="hh-crumbs" aria-label={t('文件夹')}>
          {listing.path && pathCrumbs(listing.path).map((crumb) => (
            <button key={crumb.path} type="button" onClick={() => goTo(crumb.path)}>{crumb.label}</button>
          ))}
        </nav>
        <button type="button" className="hh-icon-button" aria-label={t('前往文件夹')} onClick={() => {
          void promptDialog(t('文件夹路径'), listing.path ?? '').then((path) => { if (path?.trim()) goTo(path.trim()); });
        }}><Icon name="pencil" size={18} /></button>
        <label className="hh-search">
          <Icon name="search" size={18} />
          <input type="search" value={query} placeholder={t('搜索此文件夹')} aria-label={t('搜索此文件夹')} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <button type="button" className="hh-icon-button" aria-label={t('关闭')} onClick={onClose}><Icon name="x" size={20} /></button>
      </header>
      <div className="hh-sheet-body">
        <div className="hh-files-bar">
          <div className="hh-segments">
            {KINDS.filter(([id]) => !pick || pick.kinds.length > 1 || id === kind).map(([id, label]) => <button key={id} type="button" aria-pressed={kind === id} onClick={() => setKind(id)}>{t(label)}</button>)}
          </div>
          {(!pick || pick.multiple) && (
            <button type="button" className="hh-button" disabled={files.length === 0} onClick={toggleAll}>{t(allSelected ? '取消全选' : '全选')}</button>
          )}
        </div>
        {listing.problem ? (
          <div className="hh-empty" role="alert">
            <Icon name="folder" size={28} />
            <p>{t(browseProblem(listing.problem) ?? listing.problem.message)}</p>
          </div>
        ) : (
          <div ref={gridRef} className="hh-file-grid" aria-busy={loading}>
            {entries.map((entry) => (
              <button key={entry.path} type="button" className="hh-file" data-kind={entry.kind}
                aria-pressed={entry.kind === 'directory' ? undefined : selected.has(entry.path)}
                onClick={() => (entry.kind === 'directory' ? goTo(entry.path) : toggle(entry.path))}>
                <Icon name={ICONS[entry.kind]} size={24} />
                <span>{entry.name}</span>
                {entry.kind === 'directory' ? <Icon name="chevronDown" size={18} /> : <small>{formatSize(entry.size ?? 0)}</small>}
                {selected.has(entry.path) && <i className="hh-check"><Icon name="check" size={16} /></i>}
              </button>
            ))}
            {!loading && entries.length === 0 && <p className="hh-empty">{t(query ? '没有找到文件' : '这个文件夹里没有媒体文件')}</p>}
            {listing.nextOffset !== null && (
              <button type="button" className="hh-button" disabled={loading} onClick={() => { void loadMore(); }}>{t('显示更多')}</button>
            )}
          </div>
        )}
      </div>
      <footer className="hh-sheet-foot">
        <button type="button" className="hh-button" disabled={importing} onClick={openSystemPicker}>{t('系统文件选择器')}</button>
        <input ref={pickerRef} type="file" data-system-picker accept="video/*,audio/*,image/*" multiple hidden
          onChange={(event) => { void importPicked(event.target.files); event.target.value = ''; }} />
        <span role="status">{importing ? t('正在导入媒体…') : selected.size > 0 && t('已选择 {n} 个文件', { n: selected.size })}</span>
        {pick ? (
          <button type="button" className="hh-button hh-primary" disabled={!selected.size || importing} onClick={() => { void givePicked(); }}>{t('使用这个文件')}</button>
        ) : (
          <>
            <button type="button" className="hh-button" disabled={!selected.size || importing} onClick={() => { void runImport(false); }}>{t('导入')}</button>
            <button type="button" className="hh-button hh-primary" disabled={!selected.size || importing} onClick={() => { void runImport(true); }}>{t('导入并加到时间线')}</button>
          </>
        )}
      </footer>
    </section>
  );
}
