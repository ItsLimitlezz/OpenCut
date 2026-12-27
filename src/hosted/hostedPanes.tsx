// The pages of Settings that a server has in place of those of the desktop app.
import { useEffect, useState, type ReactNode } from 'react';
import type { ApprovedPath, ServerStorage, ServerStorageChange, ServerStorageError } from '../../shared/hosted-editor';
import { browseBtn, fieldCardBox, pane } from '../components/settings/settingsVendorPane.styles';
import { VendorIcon, type VendorId } from '../components/settings/vendorIcons';
import { confirmDialog } from '../handheld/dialogs/dialogs';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { onOwnMachine } from './availability';
import { FolderPicker } from './FolderPicker';
import { OperationError } from './headlessClient';
import { NoteButton } from './notes';
import { PageScaleSelect } from './PageScaleSelect';
import { messageOf } from './retry';
import { loadStorage, moveStorage, useServerStorage } from './serverStorage';

type Translate = ReturnType<typeof useT>;

function reasonText(t: Translate, reason: ServerStorageError): string {
  switch (reason) {
    case 'fixed': return t('服务器的配置已指定文件夹，因此无法在此更改。');
    case 'busy': return t('还有任务正在进行，或者有其他程序正在使用工程库。请稍后重试。');
    case 'low-space': return t('目标磁盘的可用空间不足。');
    case 'occupied': return t('所选文件夹中已有名为 CTD Edit Studio 的文件夹。请选择其他文件夹，或先移走它。');
    case 'network-disk': return t('工程不能放在网络磁盘（NAS）上，否则工程库可能损坏。请选择服务器内置或直接连接的磁盘。媒体文件可以放在 NAS 上。');
    case 'no-links': return t('此磁盘不支持媒体文件所需的硬链接。请选择其他文件夹。');
    case 'import-folder': return t('所有用户都可以从此文件夹导入文件，因此它不能存放服务器自己的文件。');
    case 'unreachable': return t('服务器无法写入此文件夹。它所在的磁盘可能未挂载，或者编号为 1000 的用户没有写入权限。');
    case 'changed': return t('移动期间有其他程序修改了工程库。请重试。');
    case 'failed': return t('移动文件时出错。详细原因在服务器的日志中。');
  }
}

function errorText(t: Translate, error: unknown): string {
  const reason = error instanceof OperationError ? error.details.reason : undefined;
  return typeof reason === 'string' ? reasonText(t, reason as ServerStorageError) : messageOf(error);
}

const gigabytes = (bytes: number) => (bytes / 1e9).toFixed(bytes < 1e10 ? 1 : 0);
const placeText = ({ folder, path }: ApprovedPath, own: string) => [folder, ...path.split('/').filter(Boolean), own].join(' / ');
const isSame = (one: ApprovedPath | null, other: ApprovedPath | null) => one?.folder === other?.folder && one?.path === other?.path;

function Place({ title, text: place, note, disabled, isElsewhere, resetLabel, onChoose, onReset }: {
  title: string; text: string; note: string; disabled: boolean; isElsewhere: boolean; resetLabel: string; onChoose: () => void; onReset: () => void;
}) {
  const t = useT();
  return (
    <div role="group" aria-label={title} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <b style={{ fontSize: 12 }}>{title}</b>
      <span style={{ fontSize: 12.5, overflowWrap: 'anywhere' }}>{place}</span>
      <span style={text}>{note}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <button type="button" disabled={disabled} onClick={onChoose} style={browseBtn}>{t('选择文件夹')}</button>
        {isElsewhere && <button type="button" disabled={disabled} onClick={onReset} style={browseBtn}>{resetLabel}</button>}
      </div>
    </div>
  );
}

function Progress({ moving, isSilent }: { moving: NonNullable<ReturnType<typeof useServerStorage>['moving']>; isSilent: boolean }) {
  const t = useT();
  const { phase, doneBytes, totalBytes } = moving;
  return (
    <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <b style={{ fontSize: 12.5 }}>
        {phase === 'switching' ? t('正在切换到新文件夹…') : totalBytes ? t('正在复制 {done} / {total} GB', { done: gigabytes(doneBytes), total: gigabytes(totalBytes) }) : t('正在准备移动…')}
      </b>
      <progress value={totalBytes ? doneBytes / totalBytes : undefined} style={{ width: '100%', accentColor: theme.accent }} />
      <span style={text}>{t('在此期间编辑器无法使用，之后会自动恢复。未保存的更改保留在各自的浏览器中。你可以关闭此窗口。')}</span>
      {isSilent && <span role="alert" style={{ ...text, color: theme.danger }}>{t('服务器已有一段时间没有响应。请在服务器上查看它的日志。')}</span>}
    </div>
  );
}

function Folders({ status }: { status: ServerStorage }) {
  const t = useT();
  const [wish, setWish] = useState<ServerStorageChange>(status);
  const [picking, setPicking] = useState<keyof ServerStorageChange | null>(null);
  const { fixed, jobs, freeBytes } = status;
  const isChanged = !isSame(wish.projects, status.projects) || !isSame(wish.media, status.media);
  const disabled = fixed || jobs > 0;
  const free = (what: keyof ServerStorageChange) => {
    const bytes = freeBytes[what];
    if (!isSame(wish[what], status[what])) return t('尚未移动');
    return bytes === null ? '' : t('可用空间 {n} GB', { n: gigabytes(bytes) });
  };
  const projectsText = wish.projects ? placeText(wish.projects, 'CTD Edit Studio') : t('服务器自己的磁盘');
  const mediaText = wish.media ? placeText(wish.media, 'CTD Edit Studio media') : t('与工程放在一起');
  const move = async () => {
    const isAgreed = await confirmDialog(t('移动服务器的文件？\n工程：{projects}\n媒体：{media}\n编辑器会重新启动，复制完成前任何人都无法使用。旧文件夹会保留，直到你自己删除。', { projects: projectsText, media: mediaText }));
    if (isAgreed) await moveStorage({ projects: wish.projects, media: wish.media });
  };
  return (
    <>
      <Place title={t('工程文件夹')} text={projectsText} note={free('projects')} disabled={disabled} isElsewhere={wish.projects !== null} resetLabel={t('使用服务器自己的磁盘')}
        onChoose={() => setPicking('projects')} onReset={() => setWish({ ...wish, projects: null })} />
      <Place title={t('媒体文件夹')} text={mediaText} note={free('media')} disabled={disabled} isElsewhere={wish.media !== null} resetLabel={t('与工程放在一起')}
        onChoose={() => setPicking('media')} onReset={() => setWish({ ...wish, media: null })} />
      <p style={text}>{t('工程必须放在服务器内置或直接连接的磁盘上。上传、生成和转换的媒体文件也可以放在 NAS 上。只能使用已批准且可写入的文件夹。')}</p>
      {fixed && <p style={text}>{reasonText(t, 'fixed')}</p>}
      {jobs > 0 && <p style={text}>{t('有 {n} 个任务正在进行。请等待它们结束后再移动。', { n: jobs })} <button type="button" onClick={() => void loadStorage()} style={browseBtn}>{t('重试')}</button></p>}
      {isChanged && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          <NoteButton isMain disabled={disabled} onClick={() => void move()}>{t('移动文件')}</NoteButton>
          <NoteButton onClick={() => setWish(status)}>{t('取消')}</NoteButton>
        </div>
      )}
      {picking && (
        <FolderPicker choose="folder" needsWriting title={picking === 'projects' ? t('工程文件夹') : t('媒体文件夹')} onClose={() => setPicking(null)}
          onChoose={(place) => { setWish({ ...wish, [picking]: place }); setPicking(null); }} />
      )}
    </>
  );
}

function StoragePane() {
  const t = useT();
  const { status, moving, isSilent, isDone, error } = useServerStorage();
  useEffect(() => { void loadStorage(); }, []);
  return (
    <>
      {moving && <Progress moving={moving} isSilent={isSilent} />}
      {!moving && error != null && <p role="alert" style={{ ...text, color: theme.danger }}>{errorText(t, error)}</p>}
      {!moving && isDone && <p role="status" style={text}>{t('服务器的文件已移动。')} {t('旧文件仍在原来的位置，名称以 moved- 开头或包含 -moved-。确认一切正常后可以删除。')}</p>}
      {!moving && status?.error && <p role="alert" style={{ ...text, color: theme.danger }}>{t('上次移动没有完成，一切保持原样。')} {reasonText(t, status.error)}</p>}
      {!moving && status && <Folders key={JSON.stringify([status.projects, status.media])} status={status} />}
      {!moving && !status && error == null && <p style={text}>{t('加载中…')}</p>}
    </>
  );
}

function Pane({ title, icon, children }: { title: string; icon: VendorId; children: ReactNode }) {
  return (
    <div style={pane}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <VendorIcon vendor={icon} size={18} />
        <b style={{ fontSize: 13 }}>{title}</b>
      </div>
      <section style={{ ...fieldCardBox, display: 'flex', flexDirection: 'column', gap: 12 }}>{children}</section>
    </div>
  );
}

function StoragePage() {
  const t = useT();
  return <Pane title={t('服务器的文件夹')} icon="localdisk"><StoragePane /></Pane>;
}

function ScalePage() {
  const t = useT();
  return (
    <Pane title={t('界面缩放')} icon="localasr">
      <PageScaleSelect />
      <p style={text}>{t('只对你和这个浏览器有效，立即生效。其他人可在账户菜单中设置自己的大小。')}</p>
    </Pane>
  );
}

export function hostedPane(page: string): ReactNode {
  if (onOwnMachine()) return null;
  if (page === 'storage/projects') return <StoragePage />;
  return page === 'display/scale' ? <ScalePage /> : null;
}

/** What differs on a server from the description in settingsSchema.ts. */
export function hostedNote(page: string): string | undefined {
  if (onOwnMachine() || page !== 'storage/r2') return undefined;
  return '服务器会把媒体文件夹中的内容（上传、生成和转换的媒体）在后台复制到此存储桶，本地缺少文件时自动取回。'
    + '工程、账户、导出的成片、仍在导入文件夹中的原始文件以及大于 5 GB 的文件不会被复制，因此它不能代替备份。'
    + '在此删除的文件会保留在存储桶中。请为此服务器使用单独的存储桶，并在 Cloudflare 控制台创建权限为 Object Read & Write 的 R2 API Token。';
}

const text: React.CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.5, color: theme.textDim };
