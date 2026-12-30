// "Import from a link" as the page sees it: /api/import-url looks at the link and downloads. A link to a
// media file comes as it is; the page of a video goes through yt-dlp on the computer or server of the app.
import type {
  FailedLink, ImportedLink, LinkEvent, LinkPreview, LinkProblem, LinkProgress, LinkQuality, LinkToolStatus,
} from '../../shared/link-import';
import { t } from '../i18n/locale';
import { errorText } from '../i18n/message';
import type { MobileUploadRecord } from './mobileUploadApi';

export class LinkImportFailure extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'LinkImportFailure';
    this.code = code;
  }
}

type Progress = (progress: LinkProgress) => void;

/** One line of JSON per step, and the answer in the last one. Aborting `signal` hangs up, which stops the download. */
async function ask<Answer extends { readonly ok: true }>(path: string, body: object, signal: AbortSignal, onProgress?: Progress): Promise<Answer> {
  const response = await fetch(`/api/import-url${path}`, {
    method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
  });
  let answer: Answer | FailedLink | undefined;
  const read = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as LinkEvent | Answer;
    if ('progress' in event) onProgress?.(event.progress);
    else answer = event as Answer | FailedLink;
  };
  let rest = '';
  const decoder = new TextDecoder();
  const reader = response.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    const lines = (rest + decoder.decode(part.value, { stream: true })).split('\n');
    rest = lines.pop()!;
    lines.forEach(read);
  }
  read(rest);
  signal.throwIfAborted();
  if (answer?.ok) return answer;
  throw new LinkImportFailure(answer?.error ?? `HTTP ${response.status}`, answer?.code);
}

export const inspectLink = async (url: string, signal: AbortSignal, onProgress?: Progress): Promise<LinkPreview> => (
  (await ask<{ ok: true; preview: LinkPreview }>('/inspect', { url }, signal, onProgress)).preview);

export const importLink = (url: string, quality: LinkQuality | undefined, signal: AbortSignal, onProgress?: Progress): Promise<ImportedLink> => (
  ask<ImportedLink>('', { url, ...(quality ? { quality } : {}) }, signal, onProgress));

export const updateLinkTool = (signal: AbortSignal, onProgress?: Progress): Promise<LinkToolStatus & { ok: true; updated: boolean }> => (
  ask('/tool', {}, signal, onProgress));

export async function linkToolStatus(): Promise<LinkToolStatus> {
  const response = await fetch('/api/import-url/tool');
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json() as LinkToolStatus;
}

/** For the import that files from a phone take too: they are in the library already. */
export function recordOfLink({ path, bytes, contentType, contentHash, filename, title, sourcePage }: ImportedLink): MobileUploadRecord {
  const stored = path.split('/').pop()!;
  // The extension that the server gave the file tells its kind; the name in the link may have none or another one.
  const extension = /\.[a-z\d]+$/i.exec(stored)?.[0] ?? '';
  const name = filename.toLowerCase().endsWith(extension) ? filename : `${filename}${extension}`;
  return { id: stored, name, mime: contentType ?? '', bytes, path, createdAt: Date.now(), contentHash, title, sourcePage };
}

const PROBLEM_TEXTS: Record<LinkProblem, string> = {
  unavailable: '该视频是私密视频，或已被删除。',
  region: '该视频在此设备或服务器所在的地区不可用。',
  login: '此页面需要登录。应用不会在任何网站登录，请用其他方式获取文件后再上传。',
  robot_check: '该网站把此设备或服务器当作机器人，并要求登录。请稍后再试，或直接上传文件。',
  unsupported: '此页面上没有找到视频，或该网站不受支持。',
  drm: '该视频受版权保护技术限制，无法下载。',
  live: '这是直播，或尚未开始。请等录像可用后再试。',
  playlist: '此链接指向一个包含多个视频的列表。请使用单个视频的链接。',
  outdated: '网站的回应与预期不符。网站经常变化，更新 yt-dlp 通常可以解决。',
  too_large: '文件超过了导入大小上限。如有较低的画质，请选择它。',
  timeout: '下载时间过长，已停止。',
  blocked_address: '此链接指向的地址不在公共互联网上，因此没有打开。',
  unreachable: '无法访问该网站。请检查链接和网络连接。',
  disk_full: '磁盘空间不足。',
  tool_missing: '缺少读取此类页面所需的程序 yt-dlp，且无法下载它。请检查网络连接后重试。',
  not_media: '下载的内容不是编辑器可用的媒体文件。',
  failed: '无法下载该视频。',
};
const OTHER_TEXTS: Readonly<Record<string, string>> = {
  browser: '无法读取文件。请检查直链、格式和大小，或改从同步文件夹导入。',
  upstream_http: '该地址没有提供文件。请检查链接是否仍然有效。',
  upstream_unreachable: PROBLEM_TEXTS.unreachable,
  checksum: '下载的 yt-dlp 与官方版本的校验和不一致，因此没有使用。',
  broken: '新版 yt-dlp 无法在此设备上运行，继续使用之前的版本。',
};

/** What a person reads about an error, in the language of the app. */
export function linkProblemText(error: unknown): string {
  const code = error instanceof LinkImportFailure ? error.code ?? '' : '';
  const known = Object.hasOwn(PROBLEM_TEXTS, code) ? PROBLEM_TEXTS[code as LinkProblem] : OTHER_TEXTS[code];
  return known ? t(known) : errorText(error);
}

/** Whether an update of yt-dlp is worth a try. */
export const mayHelpToUpdate = (error: unknown): boolean => (
  error instanceof LinkImportFailure && ['outdated', 'unsupported', 'failed', 'robot_check'].includes(error.code ?? ''));

/** Megabytes for people. */
export function sizeText(bytes: number): string {
  const mb = bytes / 1_000_000;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb >= 10 ? Math.round(mb) : Math.max(0.1, mb).toFixed(1)} MB`;
}
export function lengthText(seconds: number): string {
  const all = Math.round(seconds);
  const [hours, minutes, rest] = [Math.floor(all / 3600), Math.floor(all / 60) % 60, all % 60];
  const two = (value: number) => String(value).padStart(2, '0');
  return hours ? `${hours}:${two(minutes)}:${two(rest)}` : `${minutes}:${two(rest)}`;
}

/** Whether the path of a link has the name of a media file. The browser fetches such a link by itself, as before. */
export function looksLikeMediaFile(link: string): boolean {
  try {
    return /\.(mp4|m4v|mov|webm|mkv|avi|mp3|wav|m4a|aac|ogg|opus|weba|flac|png|jpe?g|gif|webp|avif|heic|heif|svg)$/i.test(new URL(link.trim()).pathname);
  } catch {
    return false;
  }
}
