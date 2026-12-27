// POST /api/import-url: brings a file from the internet into the media library. A link to a media file is
// fetched as it is; a link to the page of a video goes to yt-dlp (server/link-import).
//   /inspect  what is behind a link, before anything is downloaded
//   /tool     which yt-dlp is used (GET), and its update (POST)
// With `Accept: application/x-ndjson` the answer is one LinkEvent per line, with the progress. When the
// caller hangs up, whatever runs is stopped and its files are removed.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { isLinkQuality, linkFilename, type LinkEvent, type LinkPreview, type LinkProgress } from '../../shared/link-import.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import { scrubInternalPaths } from '../error-scrub.ts';
import { extensionOf, filenameOf, LinkRefusal, openMedia, saveMedia } from '../link-import/media-link.ts';
import { DOWNLOAD_MS, downloadPage, lookAtPage, previewOf, type LinkNetwork, type LinkPage, type LinkRun } from '../link-import/page.ts';
import { LinkImportError } from '../link-import/problem.ts';
import { withWorkFolder } from '../link-import/run.ts';
import { toolStatus, ToolUpdateError, updateTool } from '../link-import/tool.ts';
import { uploadDir } from '../media-dir.ts';
import { UploadTooLargeError } from '../r2.ts';
import { safePublicFetch } from '../safe-public-fetch.ts';
import { TaskLimiter } from '../task-limiter.ts';
import { probeImportedFile } from './import-probe.ts';
import { ImportUnreachableError } from './import-url-errors.ts';
import { maxUploadBytes, readBody, sendJson } from './upload-route-http.ts';
import { fileErrorCode, mirrorUpload } from './upload-route-storage.ts';

type Logger = ViteDevServer['config']['logger'];

/** Replaced in tests. */
export interface ImportUrlDependencies {
  readonly fetch: typeof safePublicFetch;
  readonly network?: LinkNetwork;
  readonly update: typeof updateTool;
}

interface ImportBody { url?: string; name?: string; quality?: unknown }
interface Call {
  readonly body: ImportBody;
  readonly url: string;
  readonly signal: AbortSignal;
  readonly progress: (progress: LinkProgress) => void;
}

/** The last step of both ways: the file gets its place in the library. */
async function publish(part: string, extension: string, contentType: string | undefined, logger: Logger) {
  const name = `${randomUUID()}${extension}`;
  // Judge the bytes before anything (the pool, R2) can hold on to them: an error page
  // saved as .mp4 is a failure now, not a dead asset the agent discovers later.
  const probed = await probeImportedFile(part, name);
  if ('error' in probed) throw new LinkRefusal(200, probed.error, 'not_media');
  const path = join(uploadDir(), name);
  await rename(part, path);
  await mirrorUpload(name, path, contentType, logger, 'import-url→R2');
  // Measured by the local ffprobe, so the agent need not probe (or re-download) the file.
  return { name, path: `/media/uploads/${name}`, probe: probed.probe ?? undefined };
}

async function importMedia(call: Call, response: Response, maxBytes: number, logger: Logger): Promise<LinkEvent> {
  const contentType = response.headers.get('content-type') ?? undefined;
  const nameHint = typeof call.body.name === 'string' ? call.body.name.trim() : undefined;
  const directory = uploadDir();
  await mkdir(directory, { recursive: true });
  const part = join(directory, `.${randomUUID()}.part`);
  try {
    const { bytes, contentHash } = await saveMedia(response, part, maxBytes, call.progress);
    const { name, path, probe } = await publish(part, extensionOf(call.url, contentType ?? null, nameHint), contentType, logger);
    return {
      ok: true, path, bytes, contentHash, contentType, filename: nameHint || filenameOf(call.url, name), sourceUrl: call.url, probe,
    };
  } catch (error) {
    await unlink(part).catch(() => undefined);
    throw error;
  }
}

const REMEMBER_MS = 10 * 60_000;
/** What was found on a page, so that the download after the choice does not have to look again. */
const looked = new Map<string, { readonly page: LinkPage; readonly at: number }>();

function remember(url: string, page: LinkPage): void {
  looked.delete(url);
  looked.set(url, { page, at: Date.now() });
  if (looked.size > 5) looked.delete(looked.keys().next().value!);
}
function remembered(url: string): LinkPage | undefined {
  const known = looked.get(url);
  return known && Date.now() - known.at < REMEMBER_MS ? known.page : undefined;
}

/** Each one is a program with a network of its own, and often a conversion afterwards. */
const atOnce = new TaskLimiter(3);

async function onPage<Result>(call: Call, network: LinkNetwork | undefined, maxBytes: number, work: (run: LinkRun) => Promise<Result>): Promise<Result> {
  const release = await atOnce.acquire(call.signal);
  try {
    // Beside the library, so that the finished file only has to be renamed.
    return await withWorkFolder(uploadDir(), (workDir) => work({ workDir, signal: call.signal, maxBytes, onProgress: call.progress, network }));
  } catch (error) {
    call.signal.throwIfAborted();
    throw fileErrorCode(error) === 'ENOSPC' ? new LinkImportError('disk_full', { cause: error }) : error;
  } finally {
    release();
  }
}

async function importPage(call: Call, network: LinkNetwork | undefined, maxBytes: number, logger: Logger): Promise<LinkEvent> {
  const quality = call.body.quality ?? 'best';
  if (!isLinkQuality(quality)) throw new LinkRefusal(400, 'quality must be best, 1080p, 720p or audio');
  return onPage(call, network, maxBytes, async (run) => {
    const page = remembered(call.url) ?? await lookAtPage(call.url, run);
    const file = await downloadPage(page, quality, run);
    call.progress({ phase: 'finish' });
    const extension = extname(file);
    const [{ size }, contentHash] = await Promise.all([stat(file), sha256File(file)]);
    call.signal.throwIfAborted();
    const { path, probe } = await publish(file, extension, undefined, logger);
    return {
      ok: true, path, bytes: size, contentHash, probe,
      filename: linkFilename(page.title, extension), sourceUrl: call.url, title: page.title, sourcePage: page.sourcePage,
    };
  });
}

async function inspect(call: Call, network: LinkNetwork | undefined, maxBytes: number, get: typeof safePublicFetch): Promise<{ ok: true; preview: LinkPreview }> {
  const response = await openMedia(call.url, call.signal, maxBytes, get);
  if (response) {
    await response.body?.cancel().catch(() => undefined);
    const bytes = Number(response.headers.get('content-length'));
    return { ok: true, preview: { kind: 'media', filename: filenameOf(call.url, 'media'), ...(bytes ? { bytes } : {}) } };
  }
  return onPage(call, network, maxBytes, async (run) => {
    const page = await lookAtPage(call.url, run);
    remember(call.url, page);
    return { ok: true, preview: await previewOf(page, call.signal) };
  });
}

function failure(error: unknown): { status: number; body: { ok: false; error: string; code?: string } } {
  if (error instanceof Error && error.name === 'TimeoutError') return failure(new LinkImportError('timeout'));
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof LinkRefusal) return { status: error.status, body: { ok: false, error: message, ...(error.code ? { code: error.code } : {}) } };
  if (error instanceof UploadTooLargeError) return { status: 413, body: { ok: false, error: message, code: 'too_large' } };
  if (error instanceof LinkImportError || error instanceof ImportUnreachableError) return { status: 200, body: { ok: false, error: message, code: error.code } };
  if (error instanceof ToolUpdateError) return { status: 200, body: { ok: false, error: message, code: error.reason } };
  return { status: 200, body: { ok: false, error: scrubInternalPaths(message) } };
}

export function createImportUrlRoute(
  logger: Logger, { fetch: get, network, update }: ImportUrlDependencies = { fetch: safePublicFetch, update: updateTool },
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const handlers: Record<string, (call: Call) => Promise<unknown>> = {
    '/': async (call) => {
      const maxBytes = maxUploadBytes();
      const response = await openMedia(call.url, call.signal, maxBytes, get);
      return response ? importMedia(call, response, maxBytes, logger) : importPage(call, network, maxBytes, logger);
    },
    '/inspect': (call) => inspect(call, network, maxUploadBytes(), get),
    '/tool': async (call) => ({ ok: true, ...await update(call.signal, call.progress) }),
  };
  return async (req, res) => {
    const path = (req.url ?? '/').split('?')[0]!.replace(/(?<=.)\/$/, '') || '/';
    const handler = Object.hasOwn(handlers, path) ? handlers[path] : undefined;
    if (!handler) return sendJson(res, 404, { error: 'not found' });
    if (req.method === 'GET' && path === '/tool') {
      return toolStatus().then((status) => sendJson(res, 200, status), (error: unknown) => sendJson(res, 500, { error: failure(error).body.error }));
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed — use POST' });

    const gone = new AbortController();
    res.once('close', () => gone.abort(new Error('the caller has hung up')));
    const inLines = (req.headers.accept ?? '').includes('application/x-ndjson');
    let last = { phase: '', at: 0 };
    let later: ReturnType<typeof setTimeout> | undefined;
    const progress = (value: LinkProgress) => {
      clearTimeout(later);
      if (!inLines || res.destroyed) return;
      const wait = value.phase === last.phase ? last.at + 250 - Date.now() : 0;
      // Not dropped: when the connection stalls, nothing follows, and the bar would stay at an old value.
      if (wait > 0) return void (later = setTimeout(progress, wait, value));
      last = { phase: value.phase, at: Date.now() };
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write(`${JSON.stringify({ progress: value } satisfies LinkEvent)}\n`);
    };
    const answer = (status: number, body: unknown) => {
      clearTimeout(later);
      if (res.destroyed) return;
      if (res.headersSent) res.end(`${JSON.stringify(body)}\n`);
      else sendJson(res, status, body);
    };
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}') as ImportBody;
      const signal = AbortSignal.any([gone.signal, AbortSignal.timeout(DOWNLOAD_MS)]);
      answer(200, await handler({ body, url: String(body.url ?? '').trim(), signal, progress }));
    } catch (error) {
      if (gone.signal.aborted) return;
      const { status, body } = failure(error);
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
      logger.error(`[import-url] ${body.error}${cause}`);
      answer(status, body);
    }
  };
}
