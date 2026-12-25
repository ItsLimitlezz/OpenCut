import type { Plugin } from 'vite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';
import { isSafeUploadName, resolveUploadFile, serveDiskFile, uploadDir, uploadReadDirs } from '../media-dir.ts';
import { derivativeQueue, type DerivativeLease, type DerivativeQueue, type DerivativeWork } from '../derivative-queue.ts';
import { clearPreviewProbeCache, handlePreviewProxy, handlePreviewProxyFile } from '../preview-proxy.ts';
import { capturePreviewGenerationEpoch, invalidatePreviewGenerations, isPreviewGenerationCurrent } from '../preview-cache-epoch.ts';
import { editorCredentialAuthorized } from '../editor-auth.ts';
import { PEAKS_PER_SECOND, probe, computePeaks, buildFilmstrip, buildFrame } from './media-preview-transforms.ts';

const PREVIEW_TRANSFORM_VERSION = 'preview-v3';
let defaultPreviewMaxBytes = 512 * 1024 * 1024;
const PREVIEW_GC_INTERVAL_MS = 5 * 60_000;
const activePreviewPaths = new Set<string>();
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}
/** Derivative endpoints spawn ffmpeg/ffprobe per request; gate them on the
 * same loopback + local-Host shape as the media reads they derive from. */
function requireEditorRead(req: IncomingMessage, res: ServerResponse): boolean {
  if (editorCredentialAuthorized(req, false)) return true;
  req.resume();
  sendJson(res, 403, { error: 'local editor request required' });
  return false;
}
function uploadNameFromSrc(src: string): string | null {
  const clean = decodeURIComponent((src.split('?')[0] ?? '').trim());
  const m = clean.match(/^\/media\/uploads\/([^/]+)$/);
  if (!m) return null;
  return isSafeUploadName(m[1]) ? m[1] : null;
}
function previewDir(root = uploadDir()): string {
  return join(root, '.preview');
}

export interface PreviewSourceFingerprint { size: number; mtimeMs: number }

export function previewFingerprint(source: PreviewSourceFingerprint): string {
  return `${PREVIEW_TRANSFORM_VERSION}-${Math.max(0, Math.floor(source.size))}-${Math.max(0, Math.floor(source.mtimeMs * 1000))}`;
}

export function previewCachePath(
  name: string,
  source: PreviewSourceFingerprint,
  kind: string,
  ext: string,
): string {
  const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return join(previewDir(), `${safeName}.${previewFingerprint(source)}.${kind}.${ext}`);
}

export interface PreviewCacheEntry { path: string; bytes: number; lastAccessedAt: number }

export function selectPreviewEvictions(
  entries: PreviewCacheEntry[],
  maxBytes: number,
  protectedPaths: ReadonlySet<string> = new Set(),
): string[] {
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const removed: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)) {
    if (total <= maxBytes) break;
    if (protectedPaths.has(entry.path)) continue;
    removed.push(entry.path);
    total -= entry.bytes;
  }
  return removed;
}

/** Room for the previews where MEDIA_PREVIEW_MAX_BYTES does not say. */
export function setPreviewCacheSize(bytes: number): void {
  defaultPreviewMaxBytes = bytes;
}

function previewMaxBytes(): number {
  const value = Number(process.env.MEDIA_PREVIEW_MAX_BYTES);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : defaultPreviewMaxBytes;
}

function isPreviewDerivative(name: string): boolean {
  return /\.(?:peaks\.json|strip\.jpg|frame-\d+\.jpg|poster\.jpg|proxy\.mp4|proxy-status\.json)$/.test(name);
}

async function previewEntries(): Promise<PreviewCacheEntry[]> {
  const entries: PreviewCacheEntry[] = [];
  for (const root of uploadReadDirs()) {
    const dir = previewDir(root);
    const names = await readdir(dir).catch(() => [] as string[]);
    const rows = await Promise.all(names.filter(isPreviewDerivative).map(async (name) => {
      const path = join(dir, name);
      const info = await stat(path).catch(() => null);
      return info?.isFile() ? { path, bytes: info.size, lastAccessedAt: info.mtimeMs } : null;
    }));
    entries.push(...rows.filter((entry): entry is PreviewCacheEntry => entry !== null));
  }
  return entries;
}

async function prunePreviewCache(protectedPaths: ReadonlySet<string> = new Set()): Promise<void> {
  const protectedAll = new Set([...protectedPaths, ...activePreviewPaths]);
  const victims = selectPreviewEvictions(await previewEntries(), previewMaxBytes(), protectedAll);
  await Promise.all(victims.map((path) => unlink(path).catch(() => {})));
}

export async function atomicPreviewBuild(path: string, build: (tmp: string) => Promise<void>): Promise<void> {
  await mkdir(previewDir(), { recursive: true });
  const extension = extname(path);
  const tmp = `${path}.${randomUUID()}.tmp${extension}`;
  const generation = capturePreviewGenerationEpoch(path);
  try {
    await build(tmp);
    if (!isPreviewGenerationCurrent(generation)) throw new Error('preview source was deleted during generation');
    await rename(tmp, path);
    if (!isPreviewGenerationCurrent(generation)) throw new Error('preview source was deleted during rename');
  } catch (error) {
    await unlink(tmp).catch(() => {});
    if (!isPreviewGenerationCurrent(generation)) await unlink(path).catch(() => {});
    throw error;
  }
}

export async function deleteMediaPreviewDerivatives(name: string): Promise<number> {
  if (!isSafeUploadName(name)) return 0;
  invalidatePreviewGenerations(name);
  const cacheName = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
  let removed = 0;
  for (const root of uploadReadDirs()) {
    const dir = previewDir(root);
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const candidate of names) {
      if (!candidate.startsWith(`${cacheName}.`) || !isPreviewDerivative(candidate)) continue;
      try {
        await unlink(join(dir, candidate));
        removed += 1;
      } catch { /* already removed */ }
    }
  }
  return removed;
}

async function readCachedPreview(path: string): Promise<Buffer> {
  const data = await readFile(path);
  await markPreviewRead(path);
  return data;
}


async function resolveReq(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const name = uploadNameFromSrc(url.searchParams.get('src') ?? '');
  if (!name) { sendJson(res, 400, { error: 'src must be /media/uploads/<name>' }); return null; }
  const file = resolveUploadFile(name);
  if (!file || !existsSync(file)) { sendJson(res, 404, { error: 'media not found' }); return null; }
  const source = await stat(file);
  return { name, file, source: { size: source.size, mtimeMs: source.mtimeMs } };
}

/** Build something for the preview in its turn. Whoever gave up waiting must release the lease. */
export function acquireDerivative<T>(
  queue: DerivativeQueue,
  key: string,
  work: DerivativeWork<T>,
  protectedPath = key,
): DerivativeLease<T> {
  return queue.acquire(key, async (signal) => {
    activePreviewPaths.add(protectedPath);
    try {
      return await work(signal);
    } finally {
      activePreviewPaths.delete(protectedPath);
      void prunePreviewCache();
    }
  });
}

async function runDerivative<T>(
  _req: IncomingMessage,
  res: ServerResponse,
  key: string,
  work: DerivativeWork<T>,
  protectedPath = key,
): Promise<T> {
  const lease = acquireDerivative(derivativeQueue, key, work, protectedPath);
  const release = () => lease.release();
  res.once('close', release);
  try {
    return await lease.promise;
  } finally {
    res.removeListener('close', release);
    lease.release();
  }
}

/** A build the requester stopped waiting for (page reload, effect cleanup,
 *  remount) is not a server fault: the derivative simply is not cached yet. */
export function isDerivativeCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function handleDerivativeError(
  res: ServerResponse,
  logError: (message: string) => void,
  label: string,
  error: unknown,
  errorText: PreviewAudience['errorText'] = LOCAL.errorText,
): void {
  if (res.destroyed || res.writableEnded) return;
  for (const name of ['Cache-Control', 'ETag']) res.removeHeader(name); // They were for the preview.
  if (isDerivativeCancellation(error)) {
    // Answer retryably instead of 500 so a cold first load can recover and the
    // log does not read like a server failure. A live client usually never sees
    // this: the queue gives it a fresh build (see DerivativeQueue.release).
    res.setHeader('Retry-After', '1');
    sendJson(res, 503, { error: 'derivative not ready', retryable: true });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  logError(`[${label}] ${message}`);
  sendJson(res, /spawn|ENOENT/i.test(message) ? 503 : 500, { error: errorText(message) });
}

// The preview player reads a proxy in thousands of small range requests. Scanning
// and stat-ing the whole cache (twice) on each one made every chunk ~10x slower,
// so first play sat silent for ~17 s while players initialized. Reads now only
// mark the file as recently used; eviction runs in the background, coalesced.
const PREVIEW_TOUCH_INTERVAL_MS = 60_000;
const PREVIEW_READ_PRUNE_INTERVAL_MS = 30_000;
const lastTouched = new Map<string, number>();
let readPruneQueued = false;

export function previewTouchDue(path: string, now: number, touched = lastTouched): boolean {
  if (now - (touched.get(path) ?? -Infinity) < PREVIEW_TOUCH_INTERVAL_MS) return false;
  touched.set(path, now);
  return true;
}

async function markPreviewRead(path: string): Promise<void> {
  if (previewTouchDue(path, Date.now())) {
    const now = new Date();
    await utimes(path, now, now).catch(() => {});
  }
  if (readPruneQueued) return;
  readPruneQueued = true;
  setTimeout(() => {
    readPruneQueued = false;
    void prunePreviewCache();
  }, PREVIEW_READ_PRUNE_INTERVAL_MS).unref?.();
}

export async function serveCachedFile(req: IncomingMessage, res: ServerResponse, cache: string): Promise<void> {
  activePreviewPaths.add(cache);
  try {
    await markPreviewRead(cache);
    await serveDiskFile(req, res, cache);
  } finally {
    activePreviewPaths.delete(cache);
  }
}

/** What the answers look like for somebody on this machine, or elsewhere. */
export interface PreviewAudience {
  /** Say how long the answer may be kept. True when that was all, because the browser has it already. */
  answered(req: IncomingMessage, res: ServerResponse, source: PreviewSourceFingerprint): boolean;
  errorText(message: string): string;
}

const LOCAL: PreviewAudience = {
  answered: (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return false;
  },
  errorText: (message) => message,
};

export type PreviewHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  logError: (message: string) => void,
  audience?: PreviewAudience,
) => Promise<void>;

const handleWaveform: PreviewHandler = async (req, res, logError, audience = LOCAL) => {
  try {
    const hit = await resolveReq(req, res);
    if (!hit || audience.answered(req, res, hit.source)) return;
    const cache = previewCachePath(hit.name, hit.source, 'waveform-v2.peaks', 'json');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal);
        const body = !probeResult.hasAudio
          ? { peaks: [], peaksPerSecond: PEAKS_PER_SECOND, durationMs: probeResult.durationMs }
          : {
              ...await computePeaks(hit.file, probeResult.durationMs, signal),
              durationMs: probeResult.durationMs,
            };
        await atomicPreviewBuild(cache, (tmp) => writeFile(tmp, JSON.stringify(body)));
      });
    }
    if (res.destroyed) return;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(await readCachedPreview(cache));
  } catch (error) {
    handleDerivativeError(res, logError, 'waveform', error, audience.errorText);
  }
};

const handleFilmstrip: PreviewHandler = async (req, res, logError, audience = LOCAL) => {
  try {
    const hit = await resolveReq(req, res);
    if (!hit || audience.answered(req, res, hit.source)) return;
    const cache = previewCachePath(hit.name, hit.source, 'strip', 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        await atomicPreviewBuild(cache, (tmp) => buildFilmstrip(hit.file, probeResult, tmp, signal));
      });
    }
    if (res.destroyed) return;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.end(await readCachedPreview(cache));
  } catch (error) {
    handleDerivativeError(res, logError, 'filmstrip', error, audience.errorText);
  }
};

const handleMediaFrame: PreviewHandler = async (req, res, logError, audience = LOCAL) => {
  try {
    const hit = await resolveReq(req, res);
    if (!hit) return;
    const rawTime = new URL(req.url ?? '/', 'http://localhost').searchParams.get('time');
    const requested = rawTime === null ? Number.NaN : Number(rawTime);
    if (!Number.isFinite(requested) || requested < 0) {
      sendJson(res, 400, { error: 'time must be a non-negative number' });
      return;
    }
    if (audience.answered(req, res, hit.source)) return;
    const cache = previewCachePath(hit.name, hit.source, `frame-${Math.round(requested * 1000)}`, 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        const time = Math.min(requested, Math.max(0, probeResult.durationMs / 1000 - 0.001));
        await atomicPreviewBuild(cache, (tmp) => buildFrame(hit.file, time, tmp, signal));
      });
    }
    if (res.destroyed) return;
    await serveCachedFile(req, res, cache);
  } catch (error) {
    handleDerivativeError(res, logError, 'media-frame', error, audience.errorText);
  }
};

const handleMediaPoster: PreviewHandler = async (req, res, logError, audience = LOCAL) => {
  try {
    const hit = await resolveReq(req, res);
    if (!hit || audience.answered(req, res, hit.source)) return;
    const cache = previewCachePath(hit.name, hit.source, 'poster', 'jpg');
    if (!existsSync(cache)) {
      await runDerivative(req, res, cache, async (signal) => {
        if (existsSync(cache)) return;
        const probeResult = await probe(hit.file, signal);
        if (!probeResult.width || !probeResult.height) throw new Error('not a video');
        const time = Math.min(1, Math.max(0, probeResult.durationMs / 2000));
        await atomicPreviewBuild(cache, (tmp) => buildFrame(hit.file, time, tmp, signal));
      });
    }
    if (res.destroyed) return;
    await serveCachedFile(req, res, cache);
  } catch (error) {
    handleDerivativeError(res, logError, 'media-poster', error, audience.errorText);
  }
};

export const PREVIEW_HANDLERS: Readonly<Record<string, PreviewHandler>> = {
  waveform: handleWaveform,
  filmstrip: handleFilmstrip,
  'media-frame': handleMediaFrame,
  'media-poster': handleMediaPoster,
};

export function mediaPreviewPlugin(): Plugin {
  return {
    name: 'openchatcut-media-preview',
    configureServer(server) {
      const logError = (message: string) => server.config.logger.error(message);
      const proxyDeps = {
        resolve: resolveReq, cachePath: previewCachePath, atomicBuild: atomicPreviewBuild,
        runDerivative, serveCached: serveCachedFile, sendJson, logError,
        handleError: (res: ServerResponse, label: string, error: unknown) => handleDerivativeError(res, logError, label, error),
      };
      void prunePreviewCache();
      const cleanupTimer = setInterval(() => {
        lastTouched.clear();
        clearPreviewProbeCache();
        void prunePreviewCache();
      }, PREVIEW_GC_INTERVAL_MS);
      cleanupTimer.unref?.();
      server.httpServer?.once('close', () => clearInterval(cleanupTimer));
      for (const [name, handle] of Object.entries(PREVIEW_HANDLERS)) {
        server.middlewares.use(`/api/${name}`, (req, res) => {
          if (requireEditorRead(req, res)) void handle(req, res, logError);
        });
      }
      server.middlewares.use('/api/preview-proxy-file', (req, res) => {
        if (requireEditorRead(req, res)) void handlePreviewProxyFile(req, res, proxyDeps);
      });
      server.middlewares.use('/api/preview-proxy', (req, res) => {
        if (requireEditorRead(req, res)) void handlePreviewProxy(req, res, proxyDeps);
      });
    },
  };
}
