// A link to a media file, which needs no yt-dlp. Whatever else a link leads to counts as the page of a video.
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { Readable } from 'node:stream';
import type { LinkProgress } from '../../shared/link-import.ts';
import { unreachableImportError } from '../plugins/import-url-errors.ts';
import { extFromUrlOrType } from '../plugins/upload-route-http.ts';
import { streamUploadToFile } from '../plugins/upload-stream.ts';
import { UploadTooLargeError } from '../r2.ts';
import { safePublicFetch, UnsafePublicUrlError } from '../safe-public-fetch.ts';

/** An answer that is known already, with its HTTP status. */
export class LinkRefusal extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A page or a playlist, which is only the way to the media. */
const PAGE_TYPES = new Set(['text/html', 'application/xhtml+xml', 'application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl', 'application/dash+xml']);
const MEDIA_LINK = /\.(mp4|m4v|mov|webm|mkv|avi|mp3|wav|m4a|aac|ogg|opus|weba|flac|png|jpe?g|gif|webp|avif|heic|heif|svg|cube)$/i;

function linksToFile(url: string): boolean {
  try {
    return MEDIA_LINK.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** The answer of a link to a media file, or null for a page. */
export async function openMedia(url: string, signal: AbortSignal, maxBytes: number, get: typeof safePublicFetch = safePublicFetch): Promise<Response | null> {
  if (!url) throw new LinkRefusal(400, 'url must be a public http(s) URI');
  let response: Response;
  try {
    response = await get(url, { signal, headers: { 'User-Agent': 'openchatcut-import/1.0' } });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof UnsafePublicUrlError) throw new LinkRefusal(400, error.message, 'blocked_address');
    // A blocked or blackholed host is its own outcome: named host, the remedy, and a
    // code the tool turns into a failure row instead of a dead remote src.
    throw unreachableImportError(error, url) ?? error;
  }
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const refuse = async (refusal: LinkRefusal | null) => {
    await response.body?.cancel().catch(() => undefined);
    if (refusal) throw refusal;
    return null;
  };
  if (!response.ok) {
    // Pages often answer a program with an error, and yt-dlp can still read them. A 403/404 for a file is
    // final: nothing will ever play from that URL, so the tool must not register it as a remote source.
    return refuse(linksToFile(url) ? new LinkRefusal(200, `upstream HTTP ${response.status}`, 'upstream_http') : null);
  }
  if (PAGE_TYPES.has(type)) return refuse(null);
  if (Number(response.headers.get('content-length')) > maxBytes) return refuse(new LinkRefusal(413, new UploadTooLargeError(maxBytes).message, 'too_large'));
  if (!response.body) throw new LinkRefusal(400, 'upstream empty body');
  return response;
}

/** The type counts more than an extension such as .php, and less than one of a media file. */
export function extensionOf(url: string, contentType: string | null, name?: string): string {
  const byType = extFromUrlOrType('', contentType, name);
  return linksToFile(url) || byType === '.bin' ? extFromUrlOrType(url, contentType, name) : byType;
}

export function filenameOf(url: string, fallback: string): string {
  try {
    return decodeURIComponent(url.split('?')[0]!.split('#')[0]!.split('/').filter(Boolean).pop() ?? fallback);
  } catch {
    return fallback;
  }
}

/** Writes the media of openMedia() to `path`. */
export async function saveMedia(response: Response, path: string, maxBytes: number, onProgress?: (progress: LinkProgress) => void) {
  const total = Number(response.headers.get('content-length'));
  let received = 0;
  const body = Readable.fromWeb(response.body as WebReadableStream).on('data', (chunk: Buffer) => {
    received += chunk.length;
    onProgress?.({ phase: 'download', bytes: received, ...(total ? { ratio: Math.min(1, received / total) } : {}) });
  });
  const saved = await streamUploadToFile(body, path, maxBytes);
  if (!saved.bytes) throw new LinkRefusal(400, 'upstream empty body');
  return saved;
}
