import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  APPROVED_FOLDERS_PATH, type ApprovedFolder, type ApprovedFolderEntry, type ApprovedFolderListing, type ApprovedPath,
} from '../../shared/hosted-editor';
import { backdrop, card, emptyState, fmtSize, folderBtn, iconBtn, row } from '../components/exportHistoryView';
import { Icon, type IconName } from '../components/icons';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { useDialogKeyboard } from './dialogKeyboard';
import { callRoute } from './headlessClient';
import { NoteButton } from './notes';
import { within } from './patience';
import { codeOf, messageOf } from './retry';

/** A NAS that has gone to sleep takes a while. */
const ANSWER_MS = 60_000;
/** Rows that are drawn at once. */
const PAGE = 200;
const ICONS: Record<ApprovedFolderEntry['kind'], IconName> = {
  directory: 'folder', video: 'film', audio: 'music', image: 'image', gif: 'image', svg: 'image',
};

type FolderPickerProps = {
  readonly title: string;
  /** What the button at the end says. */
  readonly action?: string;
  /** Only folders that the server may write. */
  readonly needsWriting?: boolean;
  readonly onClose: () => void;
} & (
  | { readonly choose: 'folder'; readonly onChoose: (folder: ApprovedPath) => void }
  | { readonly choose: 'files'; readonly onChoose: (files: readonly ApprovedPath[]) => void }
);

/** What is on the screen: the approved folders without a place, else what is in it, or why that cannot be shown. */
interface View {
  readonly place: ApprovedPath | null;
  readonly folders?: readonly ApprovedFolder[];
  readonly listing?: ApprovedFolderListing;
  readonly error?: unknown;
}

const inside = ({ folder, path }: ApprovedPath, name: string): ApprovedPath => ({ folder, path: path ? `${path}/${name}` : name });
const above = ({ folder, path }: ApprovedPath): ApprovedPath | null => (path ? { folder, path: path.split('/').slice(0, -1).join('/') } : null);
const keyOf = ({ folder, path }: ApprovedPath) => `${folder}/${path}`;

async function load(place: ApprovedPath | null): Promise<View> {
  const signal = within(ANSWER_MS);
  try {
    if (!place) return { place, folders: (await callRoute<{ folders: ApprovedFolder[] }>(APPROVED_FOLDERS_PATH, { signal })).folders };
    return { place, listing: await callRoute(`${APPROVED_FOLDERS_PATH}?${new URLSearchParams({ ...place })}`, { signal }) };
  } catch (error) {
    return { place, error };
  }
}

/** The place that was asked for last. The one before stays until that is there, and with it the focus. */
function useView() {
  const [view, setView] = useState<View | null>(null);
  const [isLoading, setLoading] = useState(true);
  const ticket = useRef(0);
  const go = useCallback(async (place: ApprovedPath | null) => {
    ticket.current += 1;
    const mine = ticket.current;
    setLoading(true);
    const next = await load(place);
    if (mine !== ticket.current) return;
    setView(next);
    setLoading(false);
  }, []);
  useEffect(() => {
    void go(null);
    return () => { ticket.current += 1; };
  }, [go]);
  return { view, isLoading, go };
}

function NothingApproved() {
  const t = useT();
  return (
    <>
      <p style={text}>{t('服务器上还没有批准任何文件夹。请在服务器的程序文件夹中运行，并换成你自己的文件夹：')}</p>
      <code style={code}>./docker/folders.sh add /mnt/nas/Videos</code>
      <p style={text}>{t('随后它会显示一条命令，运行后文件夹就会出现在这里。如果服务器也要写入该文件夹，请加上 --writable。')}</p>
    </>
  );
}

function Row({ icon, name, note, isChosen, disabled, onClick }: {
  icon: IconName; name: string; note?: string; isChosen?: boolean; disabled?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" aria-pressed={isChosen} disabled={disabled} onClick={onClick} title={name}
      style={{ ...entryRow, ...(isChosen ? { border: `0.5px solid ${theme.accent}` } : {}), ...(disabled ? { opacity: 0.5, cursor: 'default' } : {}) }}>
      <Icon name={icon} size={15} />
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      {note && <small style={{ color: theme.textDim, whiteSpace: 'nowrap' }}>{note}</small>}
      {isChosen && <Icon name="check" size={15} />}
    </button>
  );
}

/**
 * For administrators of a server: choose one folder, or media files, in the folders of the server that its operator
 * approved. It stays open after `onChoose`, so that whoever opened it decides when it closes.
 */
export function FolderPicker(props: FolderPickerProps) {
  const { title, action, needsWriting, onClose } = props;
  const t = useT();
  const { view, isLoading, go } = useView();
  const [chosen, setChosen] = useState<readonly ApprovedPath[]>([]);
  const [shown, setShown] = useState(PAGE);
  const dialogRef = useDialogKeyboard(onClose);
  const listRef = useRef<HTMLDivElement>(null);
  const place = view?.place ?? null;
  const isForFiles = props.choose === 'files';
  const entries = view?.listing?.entries.filter(({ kind }) => isForFiles || kind === 'directory') ?? [];
  const files = place ? entries.filter(({ kind }) => kind !== 'directory').map(({ name }) => inside(place, name)) : [];
  const isChosen = (file: ApprovedPath) => chosen.some((other) => keyOf(other) === keyOf(file));
  const areAllChosen = files.length > 0 && files.every(isChosen);

  // The button that led here is gone, so the keyboard and the controller go on with the first entry.
  useEffect(() => {
    if (!view) return;
    setShown(PAGE);
    const target = listRef.current?.querySelector<HTMLElement>('button:not(:disabled)') ?? dialogRef.current?.querySelector<HTMLElement>('button:not(:disabled)');
    target?.focus();
  }, [view, dialogRef]);

  const toggle = (file: ApprovedPath) => setChosen(isChosen(file) ? chosen.filter((other) => keyOf(other) !== keyOf(file)) : [...chosen, file]);
  const toggleAll = () => {
    const keys = new Set(files.map(keyOf));
    const others = chosen.filter((file) => !keys.has(keyOf(file)));
    setChosen(areAllChosen ? others : [...others, ...files]);
  };
  const canChoose = isForFiles ? chosen.length > 0 : Boolean(place && view?.listing) && !isLoading;
  const finish = () => {
    if (props.choose === 'files') props.onChoose(chosen);
    else if (place) props.onChoose(place);
  };
  const noteOf = ({ writable, reachable }: ApprovedFolder) => {
    if (!reachable) return t('暂时无法访问');
    return writable ? undefined : t('只读');
  };
  const errorOf = (error: unknown) => {
    if (codeOf(error) === 'unavailable') return t('服务器无法打开此文件夹。它所在的磁盘或 NAS 可能已关闭或未挂载，或者编号为 1000 的用户没有权限。');
    return codeOf(error) === 'not_found' ? t('此文件夹已不存在。') : messageOf(error);
  };

  // Not inside of the dialog that opened it, which may be scaled. React would still tell that one about the clicks.
  return createPortal(
    <div onClick={(event) => { event.stopPropagation(); onClose(); }} style={{ ...backdrop, zIndex: 1250 }}>
      <div ref={dialogRef} className="cc-hosted-touch" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(event) => event.stopPropagation()} style={{ ...card, width: 520, height: '80vh', outline: 'none', fontFamily: 'Geist, system-ui, sans-serif' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '13px 16px', borderBottom: `0.5px solid ${theme.border}` }}>
          <span style={{ flex: 1, fontSize: 14, fontWeight: 600 }}>{title}</span>
          <button type="button" onClick={onClose} title={t('关闭')} aria-label={t('关闭')} style={iconBtn}><Icon name="x" size={15} /></button>
        </div>
        {place && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px 0' }}>
            <button type="button" onClick={() => void go(above(place))} title={t('上一级文件夹')} aria-label={t('上一级文件夹')} style={folderBtn}><Icon name="arrowUp" size={14} /></button>
            <span style={{ ...text, flex: 1, overflowWrap: 'anywhere' }}>{[place.folder, ...place.path.split('/').filter(Boolean)].join(' / ')}</span>
            {files.length > 0 && <button type="button" onClick={toggleAll} style={folderBtn}>{areAllChosen ? t('取消全选') : t('全选')}</button>}
          </div>
        )}
        <div ref={listRef} aria-busy={isLoading} style={{ flex: 1, minHeight: 0, padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
          {!view && <div style={emptyState}>{t('加载中…')}</div>}
          {view?.error !== undefined && (
            <>
              <p role="alert" style={{ ...text, color: theme.danger }}>{errorOf(view.error)}</p>
              <div><NoteButton disabled={isLoading} onClick={() => void go(place)}>{t('重试')}</NoteButton></div>
            </>
          )}
          {view?.folders?.length === 0 && <NothingApproved />}
          {view?.folders?.map((folder) => (
            <Row key={folder.name} icon="folder" name={folder.name} note={noteOf(folder)} disabled={needsWriting && !folder.writable} onClick={() => void go({ folder: folder.name, path: '' })} />
          ))}
          {place && entries.slice(0, shown).map(({ name, kind, size }) => {
            const entry = inside(place, name);
            return kind === 'directory'
              ? <Row key={`${keyOf(entry)}/`} icon={ICONS[kind]} name={name} onClick={() => void go(entry)} />
              : <Row key={keyOf(entry)} icon={ICONS[kind]} name={name} note={fmtSize(size)} isChosen={isChosen(entry)} onClick={() => toggle(entry)} />;
          })}
          {entries.length > shown && <div><NoteButton onClick={() => setShown(shown + PAGE)}>{t('显示更多')}</NoteButton></div>}
          {view?.listing && entries.length === 0 && <div style={emptyState}>{isForFiles ? t('这个文件夹里没有媒体文件') : t('此文件夹中没有子文件夹')}</div>}
          {view?.listing?.truncated && entries.length <= shown && <p style={text}>{t('此文件夹中的内容过多，只显示了前面的部分。')}</p>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 12, borderTop: `0.5px solid ${theme.border}` }}>
          <span role="status" style={{ ...text, flex: 1 }}>{chosen.length > 0 && t('已选择 {n} 个文件', { n: chosen.length })}</span>
          <NoteButton onClick={onClose}>{t('取消')}</NoteButton>
          <NoteButton isMain disabled={!canChoose} onClick={finish}>{action ?? (isForFiles ? t('使用所选文件') : t('选择此文件夹'))}</NoteButton>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const text: React.CSSProperties = { margin: 0, fontSize: 12.5, lineHeight: 1.5, color: theme.textDim };
const code: React.CSSProperties = {
  padding: '8px 10px', fontSize: 11.5, borderRadius: 4, userSelect: 'text', overflowWrap: 'anywhere',
  background: theme.panelAlt, border: `0.5px solid ${theme.border}`, color: theme.text,
};
const entryRow: React.CSSProperties = {
  ...row, flex: 'none', width: '100%', justifyContent: 'flex-start', textAlign: 'left', font: 'inherit', fontSize: 13, color: theme.text, cursor: 'pointer',
};
