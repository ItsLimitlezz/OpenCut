// Brings media into the open project that the server gets by itself: from its approved folders, or from an
// address. The files do not pass through this browser. It only asks for one after the other and adds them.
import {
  SERVER_IMPORT_PATH, SERVER_MEDIA_SCAN_PATH, type ApprovedPath, type ServerImportLine, type ServerImportRequest,
  type ServerMediaFile, type ServerMediaScan,
} from '../../shared/hosted-editor';
import type { DirectoryImportedFile } from '../../shared/directory-import';
import { DirectoryScanLimitError, type DirectoryScanLimitKind } from '../../shared/directory-scan';
import type { MediaAsset } from '../editor/types';
import { t } from '../i18n/locale';
import { directoryFileToAsset } from '../media/directoryImportAsset';
import { mayChangeProject } from './activeSession';
import { openProjectId } from './availability';
import { callRoute, hostedHeaders, OperationError } from './headlessClient';
import { showTransfer } from './hostedUpload';
import { createPatience } from './patience';
import { codeOf, messageOf } from './retry';

export type ServerSource =
  | { readonly folder: string; readonly paths: readonly string[] }
  | { readonly url: string };

export const sourceOf = (chosen: readonly ApprovedPath[]): ServerSource => (
  { folder: chosen[0]!.folder, paths: chosen.map(({ path }) => path) });

/** The project, as the editor has it now. */
export interface ImportTarget {
  readonly folderId?: string;
  readonly fps: number;
  assets(): readonly MediaAsset[];
  /** The folder of the media pool with this name. It is made if there is none. */
  createFolder(name: string, parentId?: string): string;
  addAsset(asset: MediaAsset, fps: number): void;
}

/** The server says something every five seconds. */
const SILENCE_MS = 45_000;
/** After these the next file would fail as well. */
const ENDS_ALL = new Set(['away', 'storage_full', 'unauthenticated', 'forbidden']);
const NAMES_SHOWN = 3;
const EDIT_WAIT_MS = 15_000;

/** Its message is for the person. */
class ImportStopped extends Error {}

type Published = Extract<ServerImportLine, { published: unknown }>['published'];

/** The lines of an answer as they come. One that stays silent for too long is taken for a lost connection. */
async function* linesOf(response: Response, onSilence: () => void): AsyncGenerator<ServerImportLine> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  let timer = setTimeout(onSilence, SILENCE_MS);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      clearTimeout(timer);
      timer = setTimeout(onSilence, SILENCE_MS);
      if (done) return;
      const lines = (rest + value).split('\n');
      rest = lines.pop()!;
      for (const line of lines) yield JSON.parse(line) as ServerImportLine;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Null when the project has the content already. The reason of a failure is the code of the error, if the server gives one. */
async function importOne(request: ServerImportRequest, signal: AbortSignal, onProgress: (ratio: number | null) => void): Promise<Published | null> {
  const silence = new AbortController();
  try {
    const response = await fetch(SERVER_IMPORT_PATH, {
      method: 'POST', cache: 'no-store', signal: AbortSignal.any([signal, silence.signal]),
      headers: { 'Content-Type': 'application/json', ...hostedHeaders() }, body: JSON.stringify(request),
    });
    if (!response.ok || !response.body) {
      const reply = await response.json().catch(() => null) as { code?: string; error?: string; reason?: string } | null;
      throw new OperationError(reply?.reason ?? reply?.code ?? 'offline', reply?.error ?? `The server answered ${response.status}.`);
    }
    for await (const line of linesOf(response, () => silence.abort())) {
      if ('progress' in line) onProgress(line.progress);
      else if ('published' in line) return line.published;
      else if ('duplicate' in line) return null;
      else throw new OperationError(line.reason ?? line.code, line.error);
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof OperationError ? error : new OperationError('offline', String(error));
  }
  throw new OperationError('offline', 'The connection ended before the server was done.');
}

/** What the person reads about a failure. */
export function importProblem(error: unknown): string {
  switch (codeOf(error)) {
    case 'away': return t('服务器无法打开此文件夹。它所在的磁盘或 NAS 可能已关闭或未挂载，或者编号为 1000 的用户没有权限。');
    case 'library': return t('服务器把所有项目的素材存放在此文件夹中，因此不能从这里导入。请选择其他文件夹。');
    case 'unreadable': return t('服务器没有读取权限。请在服务器上允许编号为 1000 的用户读取。');
    case 'unsupported': return t('服务器不支持此文件类型。请选择常见的视频、音频或图片文件。');
    case 'broken': return t('服务器无法读取此文件。它可能已损坏、编码格式不受支持，或服务器磁盘空间不足。');
    case 'storage_full': return t('服务器磁盘空间不足，无法存放此文件。');
    case 'not_found': return t('文件已不在原来的位置。');
    case 'link': return t('服务器无法从此链接下载文件。请使用任何人都能从互联网打开的文件直链；网页和内部网络的地址不行。');
    case 'payload_too_large': return t('文件超过了服务器允许的大小。');
    case 'unauthenticated': return t('登录已失效。请重新登录后继续。');
    default: return messageOf(error);
  }
}

async function scan(source: Extract<ServerSource, { folder: string }>, signal: AbortSignal): Promise<ServerMediaScan> {
  try {
    return await callRoute<ServerMediaScan>(SERVER_MEDIA_SCAN_PATH, { body: source, signal });
  } catch (error) {
    signal.throwIfAborted();
    const { reason, limit, limitKind } = (error as OperationError).details;
    if (limitKind) throw new DirectoryScanLimitError(limitKind as DirectoryScanLimitKind, Number(limit));
    throw reason ? new OperationError(String(reason), (error as Error).message) : error;
  }
}

/** The server does not read a very large file only to compare it, so its size and time have to do. */
const isKnownFile = (assets: readonly MediaAsset[], { name, size, modifiedAt }: ServerMediaFile) => assets.some((asset) => (
  !asset.sourceContentHash && asset.sourceFilename === name && asset.sourceSize === size && asset.sourceModifiedAt === modifiedAt));

/** Each reason once, with the names of the files that have it. */
function failureText(failures: ReadonlyMap<string, readonly string[]>): string[] {
  return [...failures].map(([problem, names]) => {
    const shown = names.slice(0, NAMES_SHOWN).join(', ');
    const list = names.length > NAMES_SHOWN ? t('{names} 等 {n} 个文件', { names: shown, n: names.length }) : shown;
    return t('无法导入 {names}：{reason}', { names: list, reason: problem });
  });
}

/** Imports all of it, and returns what the person should know, or null when everything is in the project now. */
export async function importFromServer(source: ServerSource, target: ImportTarget): Promise<string | null> {
  const projectId = openProjectId();
  const controller = new AbortController();
  const { signal } = controller;
  const isLink = 'url' in source;
  const label = isLink ? t('来自链接的文件') : source.paths.length === 1 ? source.paths[0]!.split('/').pop() || source.folder : source.folder;
  const row = showTransfer(label, () => controller.abort(new ImportStopped(t('导入已取消。已导入的素材会保留。'))));
  const leave = () => {
    if (!location.hash.includes(projectId)) controller.abort(new ImportStopped(t('已离开项目，导入已停止。返回后再次选择同一文件夹，已有的素材会自动跳过。')));
  };
  globalThis.addEventListener?.('hashchange', leave);
  const added: MediaAsset[] = [];
  const failures = new Map<string, string[]>();
  const notes: string[] = [];
  let duplicates = 0;
  let stopped: string | undefined;

  const known = () => [...target.assets(), ...added];
  const add = async ({ src, contentHash, name, metadata }: Published, folders: readonly string[]) => {
    // Right after the connection was gone, the right to edit takes a moment, too.
    for (let wait = 0; wait < EDIT_WAIT_MS && !mayChangeProject(); wait += 500) await new Promise((resolve) => { setTimeout(resolve, 500); });
    signal.throwIfAborted();
    if (!mayChangeProject()) throw new ImportStopped(t('此窗口已不能编辑项目，导入已停止。'));
    const file = { ...metadata, importId: crypto.randomUUID(), src, contentHash, name } as DirectoryImportedFile;
    const folderId = folders.reduce<string | undefined>((parent, folder) => target.createFolder(folder, parent), target.folderId);
    const asset = { ...await directoryFileToAsset(file, target.fps), ...(folderId ? { folderId } : {}) };
    added.push(asset);
    target.addAsset(asset, target.fps);
  };
  /** Safe to ask again: what a lost answer had made ready is in no project. */
  const patience = createPatience(signal, (waiting) => row.update({ waiting }));
  const importInto = async (what: ApprovedPath | { url: string }, folders: readonly string[], onProgress: (ratio: number | null) => void) => {
    const request = { projectId, knownHashes: [...new Set(known().flatMap(({ sourceContentHash }) => sourceContentHash ?? []))], ...what };
    const ask = () => importOne(request, signal, onProgress);
    // A download is not repeated by itself. It may be large, or a link that works only once.
    const published = 'url' in what ? await ask() : await patience.until(ask);
    if (published) await add(published, folders);
    else duplicates += 1;
  };

  try {
    row.update({ finishing: true });
    if (isLink) {
      await importInto(source, [], (ratio) => row.update(ratio === null ? { finishing: true } : { finishing: false, ratio }));
    } else {
      const { files, unsupported, unreadable } = await patience.until(() => scan(source, signal));
      for (const [index, file] of files.entries()) {
        row.update({ name: files.length > 1 ? `${index + 1}/${files.length} · ${file.name}` : file.name, finishing: files.length === 1, ratio: index / files.length });
        if (isKnownFile(known(), file)) {
          duplicates += 1;
          continue;
        }
        try {
          await importInto({ folder: source.folder, path: file.path }, file.folders, () => undefined);
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ImportStopped || ENDS_ALL.has(codeOf(error))) throw error;
          const problem = importProblem(error);
          failures.set(problem, [...failures.get(problem) ?? [], file.name]);
        }
      }
      if (!files.length && !unreadable) notes.push(t('这个文件夹里没有媒体文件'));
      if (unsupported) notes.push(t('已跳过 {n} 个不支持的文件。', { n: unsupported }));
      if (unreadable) notes.push(t('服务器无权打开其中的 {n} 个文件夹。', { n: unreadable }));
    }
  } catch (error) {
    if (error instanceof DirectoryScanLimitError) throw error;
    stopped = error instanceof ImportStopped ? error.message : importProblem(error);
  } finally {
    globalThis.removeEventListener?.('hashchange', leave);
    row.end();
  }
  if (duplicates) notes.push(t('已跳过 {n} 个项目中已有的文件。', { n: duplicates }));
  const problems = [...(stopped ? [stopped] : []), ...failureText(failures), ...notes];
  if (!problems.length) return null;
  return [...(added.length ? [t('已导入 {n} 个文件。', { n: added.length })] : []), ...problems].join(' ');
}
