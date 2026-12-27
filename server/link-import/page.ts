// The page of a video: what is on it, and the download of it. One program run looks, another one downloads
// with what the first found, so that the choice in between does not cost a second look.
import { readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isLinkQuality, type LinkPreview, type LinkProgress, type LinkQuality } from '../../shared/link-import.ts';
import { assertDirectoryMediaFormat } from '../directory-watch-media.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { safePublicFetch, type PublicUrlResolver } from '../safe-public-fetch.ts';
import { startCheckedProxy, type Dial } from './checked-proxy.ts';
import { choicesOf, formatArgs, type PageFormat } from './formats.ts';
import { LinkImportError, problemOf } from './problem.ts';
import { ffmpegLocation, ISOLATED, JS_RUNTIME, runTool, type ToolEnd } from './run.ts';
import { ensureTool, ToolUpdateError } from './tool.ts';

const LOOK_MS = 3 * 60_000;
export const DOWNLOAD_MS = 30 * 60_000;
/** A page and its scripts, never the video. */
const MAX_LOOK_BYTES = 200 * 1024 * 1024;
const MARK = 'OCC ';

/** Replaced in tests: where names lead, and how a checked address is reached. */
export interface LinkNetwork { readonly resolver?: PublicUrlResolver; readonly dial?: Dial }

export interface LinkRun {
  /** A folder of its own for this import; see withWorkFolder(). */
  readonly workDir: string;
  readonly signal: AbortSignal;
  readonly maxBytes: number;
  readonly onProgress?: (progress: LinkProgress) => void;
  readonly network?: LinkNetwork;
}

interface PageInfo {
  readonly _type?: string;
  readonly url?: string;
  readonly title?: string;
  readonly extractor_key?: string;
  readonly webpage_url?: string;
  readonly duration?: number | null;
  readonly thumbnail?: string | null;
  readonly is_live?: boolean | null;
  readonly live_status?: string | null;
  readonly formats?: readonly PageFormat[];
  readonly entries?: readonly (PageInfo | null)[];
}
export interface LinkPage {
  /** Everything that yt-dlp found, for the download. */
  readonly info: PageInfo;
  readonly title: string;
  /** The address of the page as the site itself gives it. */
  readonly sourcePage: string;
}

const isWebAddress = (value: unknown): value is string => typeof value === 'string' && /^https?:\/\//i.test(value);

/** Titles go into file names, lists and prompts: one line, of a length that fits. */
const cleanTitle = (title: unknown): string => (
  // The last step takes half of an emoji away that the cut may have left.
  typeof title === 'string' ? title.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200).replace(/\p{Cs}/gu, '') : ''
);

interface CheckedRun { readonly args: readonly string[]; readonly maxBytes: number; readonly timeoutMs: number; readonly onLine?: (line: string) => void }

/** Runs yt-dlp behind the proxy that checks every connection, and says in our own words why it failed. */
async function runChecked(run: LinkRun, { args, maxBytes, timeoutMs, onLine }: CheckedRun): Promise<ToolEnd> {
  const tool = await ensureTool(run.signal, run.onProgress).catch((error: unknown) => {
    run.signal.throwIfAborted();
    throw error instanceof ToolUpdateError ? new LinkImportError('tool_missing', { cause: error }) : error;
  });
  const limits = new AbortController();
  const timer = setTimeout(() => limits.abort(new LinkImportError('timeout')), timeoutMs);
  const proxy = await startCheckedProxy({ maxBytes, onTooMuch: () => limits.abort(new LinkImportError('too_large')), ...run.network });
  try {
    const end = await runTool({
      tool: tool.path, workDir: run.workDir, proxyUrl: proxy.url, signal: AbortSignal.any([run.signal, limits.signal]), onLine,
      args: [...ISOLATED, ...JS_RUNTIME, '--no-playlist', '--socket-timeout', '30', '--proxy', proxy.url, ...args],
    });
    if (end.code === 0) return end;
    throw new LinkImportError(proxy.refused() ? 'blocked_address' : problemOf(end.stderr), { cause: new Error(end.stderr.trim().slice(-2000)) });
  } finally {
    clearTimeout(timer);
    proxy.close();
  }
}

async function look(url: string, run: LinkRun): Promise<PageInfo> {
  // Two entries are enough to see that it is a list; a channel can have thousands.
  const { stdout } = await runChecked(run, {
    args: ['--dump-single-json', '--flat-playlist', '--playlist-items', '1:2', '--', url], maxBytes: MAX_LOOK_BYTES, timeoutMs: LOOK_MS,
  });
  const info = JSON.parse(stdout) as PageInfo | null;
  if (!info) throw new LinkImportError('unsupported');
  return info;
}

/** What is on the page. Rejects with a LinkImportError if that is not one video that can be downloaded. */
export async function lookAtPage(url: string, run: LinkRun): Promise<LinkPage> {
  if (!isWebAddress(url)) throw new LinkImportError('unsupported');
  run.onProgress?.({ phase: 'look' });
  let info = await look(url, run);
  if (info._type === 'playlist') {
    const [only, another] = (info.entries ?? []).filter((entry) => entry !== null);
    if (another) throw new LinkImportError('playlist');
    if (!only) throw new LinkImportError('unsupported');
    // A page around one video: the entry is either that video or its address.
    info = only.formats ? only : isWebAddress(only.url) ? await look(only.url, run) : info;
  }
  if (info._type === 'playlist') throw new LinkImportError('playlist');
  if (info.is_live || info.live_status === 'is_live' || info.live_status === 'is_upcoming') throw new LinkImportError('live');
  const sourcePage = isWebAddress(info.webpage_url) ? info.webpage_url : url;
  return { info, title: cleanTitle(info.title) || new URL(sourcePage).host, sourcePage };
}

const MAX_PICTURE_BYTES = 2 * 1024 * 1024;

/** Fetched here, so that the site does not hear from the browser of whoever only looks. */
async function pictureOf(address: unknown, signal: AbortSignal): Promise<string | undefined> {
  if (!isWebAddress(address)) return undefined;
  try {
    const response = await safePublicFetch(address, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!response.ok || !/^image\/(jpeg|png|webp|avif|gif)$/.test(type) || !response.body) throw new Error('not a picture');
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > MAX_PICTURE_BYTES) throw new Error('too large');
      parts.push(part);
    }
    return `data:${type};base64,${Buffer.concat(parts).toString('base64')}`;
  } catch {
    return undefined;
  }
}

export async function previewOf({ info, title }: LinkPage, signal: AbortSignal): Promise<LinkPreview> {
  const thumbnail = await pictureOf(info.thumbnail, signal);
  return {
    kind: 'page', title, choices: choicesOf(info.formats ?? []),
    ...(typeof info.extractor_key === 'string' && info.extractor_key !== 'Generic' ? { site: info.extractor_key.slice(0, 40) } : {}),
    ...(typeof info.duration === 'number' && info.duration > 0 ? { durationSeconds: info.duration } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  };
}

interface FileProgress {
  readonly status?: string;
  readonly filename?: string;
  readonly downloaded_bytes?: number | null;
  readonly total_bytes?: number | null;
  readonly total_bytes_estimate?: number | null;
  readonly fragment_index?: number | null;
  readonly fragment_count?: number | null;
}

const PRINTS = [
  '--progress-template', `download:${MARK}file %(progress.{status,filename,downloaded_bytes,total_bytes,total_bytes_estimate,fragment_index,fragment_count})j`,
  '--progress-template', `postprocess:${MARK}finish %(progress.{status})j`,
  '--print', `before_dl:${MARK}parts %(requested_formats.:.filesize_approx)j`,
];

/** Picture and sound come one after the other; together they are one bar. Exported for its test. */
export function progressReader(onProgress: (progress: LinkProgress) => void): (line: string) => void {
  let sizes: (number | null)[] = [];
  const files = new Map<string, { bytes: number; ratio: number }>();
  return (line) => {
    if (!line.startsWith(MARK)) return;
    const [, what, json] = /^(\w+) (.*)$/.exec(line.slice(MARK.length)) ?? [];
    let value: unknown;
    try {
      value = JSON.parse(json ?? '');
    } catch {
      return;
    }
    if (what === 'parts') sizes = Array.isArray(value) ? value as (number | null)[] : [];
    if (what === 'finish') onProgress({ phase: 'finish' });
    if (what !== 'file' || !value || typeof value !== 'object') return;
    const file = value as FileProgress;
    const bytes = file.downloaded_bytes ?? 0;
    const total = file.total_bytes ?? file.total_bytes_estimate ?? 0;
    const ratio = file.status === 'finished' ? 1
      : file.fragment_count ? (file.fragment_index ?? 0) / file.fragment_count
        : total ? Math.min(1, bytes / total) : undefined;
    files.set(file.filename ?? '', { bytes, ratio: ratio ?? 0 });
    const done = [...files.values()];
    const count = Math.max(1, sizes.length, done.length);
    // By their sizes, because the sound is only a small part of it. Without sizes each counts the same.
    const known = sizes.length === count && sizes.every((size) => size) ? sizes as number[] : Array.from({ length: count }, () => 1);
    const all = known.reduce((sum, size) => sum + size, 0);
    onProgress({
      phase: 'download', bytes: done.reduce((sum, part) => sum + part.bytes, 0),
      ...(ratio === undefined ? {} : { ratio: done.reduce((sum, part, index) => sum + part.ratio * known[index]!, 0) / all }),
    });
  };
}

/** Downloads the video into the folder of `run` and gives the path of the finished file. */
export async function downloadPage({ info }: LinkPage, quality: LinkQuality, run: LinkRun): Promise<string> {
  if (!isLinkQuality(quality)) throw new LinkImportError('failed');
  const expected = choicesOf(info.formats ?? []).find((choice) => choice.quality === quality)?.bytes;
  // An estimate, so only one that is clearly over the limit ends it here.
  if (expected && expected > run.maxBytes * 1.1) throw new LinkImportError('too_large');
  const found = join(run.workDir, 'page.json');
  await writeFile(found, JSON.stringify(info));
  const out = join(run.workDir, 'out');
  run.onProgress?.({ phase: 'download', ratio: 0 });
  await runChecked(run, {
    args: [
      '--load-info-json', found, ...formatArgs(quality), ...ffmpegLocation(ffmpegBin()),
      // Its own downloader, because others do not go through the proxy for everything.
      '--downloader', 'native', '--concurrent-fragments', '4', '--max-filesize', String(run.maxBytes),
      '-P', out, '-P', `temp:${join(run.workDir, 'parts')}`, '-o', 'media.%(ext)s', '--no-mtime', '--playlist-items', '1',
      '--no-simulate', '--no-quiet', '--newline', '--progress', '--progress-delta', '0.5', ...PRINTS,
    ],
    // For repeated pieces and for the page itself, should it have to be read again.
    maxBytes: run.maxBytes * 1.05 + 64 * 1024 * 1024, timeoutMs: DOWNLOAD_MS,
    onLine: progressReader((progress) => run.onProgress?.(progress)),
  });
  const [name] = (await readdir(out).catch(() => [])).filter((file) => /^media\.[a-z\d]{2,5}$/.test(file));
  // It ends without an error when a file is larger than --max-filesize.
  if (!name) throw new LinkImportError('too_large');
  const path = join(out, name);
  if ((await stat(path)).size > run.maxBytes) throw new LinkImportError('too_large');
  await assertDirectoryMediaFormat(path, run.signal).catch((error: unknown) => {
    run.signal.throwIfAborted();
    throw new LinkImportError('not_media', { cause: error });
  });
  return path;
}
