// The media routes of the web editor. Each one finds out which file a request is about and whether the
// caller has it, before anything looks at the disk. A file that is not theirs and one that does not exist
// get the same answer. What the desktop app does under the same paths is reused, except for how long a
// browser may keep it: here a file can change on a server that many people use.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { stat } from 'node:fs/promises';
import { derivativeQueue } from '../derivative-queue.ts';
import { directoryMediaKind } from '../directory-watch-import.ts';
import { scrubInternalPaths } from '../error-scrub.ts';
import { ApiError } from '../headless/contract.ts';
import { purgedMediaOf } from '../headless/purged-media.ts';
import { lightCopy, lightCopyFile, type LightProfile } from '../headless/previews.ts';
import {
  isClientStreamAbort, resolveOrHydrateUploadFile, resolveUploadFile, serveDiskFile, uploadNameOfSource, uploadReadDirs,
} from '../media-dir.ts';
import { recordedMediaReferenceSource } from '../media-references.ts';
import { sendJson } from '../plugins/export-http.ts';
import { extractUploadAudio } from '../plugins/extract-audio.ts';
import { PREVIEW_HANDLERS, previewFingerprint, serveCachedFile, type PreviewAudience } from '../plugins/media-preview.ts';
import { normalizeUpload, type NormalizeRequestBody } from '../plugins/normalize-media.ts';
import { probeResolvedSource, resolveProbeSource } from '../plugins/probe-media.ts';
import type { RoutePolicy, WebCall } from './contract.ts';
import { requireReachable } from './folders.ts';
import { projectWithMedia, recordMedia } from './media-access.ts';

const READ = ['GET', 'HEAD'];
const UPLOADS = '/media/uploads/';

const notFound = () => new ApiError('not_found', 'None of your projects has this file. Upload it to one of them, or ask for access to the project that has it.');

/** The project through which the caller has a file, for authorize(). An admin needs none. */
async function projectsWith({ accounts, session: { user } }: WebCall, name: string | null, scope?: 'upload'): Promise<readonly string[]> {
  if (!name) throw notFound();
  const projectId = user.isAdmin ? undefined : await projectWithMedia(accounts, user, name, scope);
  // Still open in a window, although its project was deleted.
  const isPurged = projectId === null && scope !== 'upload' && (await purgedMediaOf(user.id)).has(name);
  if (projectId === null && !isPurged) throw notFound();
  // The file may be in a folder of a NAS that is off. What follows would wait for it, and everybody with it.
  for (const directory of uploadReadDirs()) {
    const source = recordedMediaReferenceSource(directory, name);
    if (source) await requireReachable(source);
  }
  return projectId ? [projectId] : [];
}

const addressedName = ({ url }: WebCall) => uploadNameOfSource(url.pathname);
const queriedName = ({ url }: WebCall) => uploadNameOfSource(url.searchParams.get('src') ?? '');
const namedInBody = ({ body }: WebCall) => uploadNameOfSource(String(body?.src ?? ''));

/** An SVG is text, which ffmpeg could take for a list of other files to open. */
function forFfmpeg(name: string): string {
  if (directoryMediaKind(name) !== 'svg') return name;
  throw new ApiError('unsupported_media_type', 'This does not work for an SVG image.');
}

/** From this server, or once more from the R2 bucket that has a copy. */
const fileOf = async (name: string) => resolveUploadFile(name) ?? (await resolveOrHydrateUploadFile(name))?.file;

async function versionOf(name: string): Promise<string> {
  const file = await fileOf(name);
  const info = file && await stat(file).catch(() => null);
  if (!info) throw notFound();
  return previewFingerprint(info);
}

/** The browser keeps a file and asks each time whether it changed. True when it did not, which is then the whole answer. */
function isKept(req: IncomingMessage, res: ServerResponse, version: string): boolean {
  const tag = `"${version}"`;
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('ETag', tag);
  // A part of the new file would not fit the parts of the old one.
  if (req.headers['if-range'] !== undefined && req.headers['if-range'] !== tag) delete req.headers.range;
  const kept = (req.headers['if-none-match'] ?? '').split(',').map((entry) => entry.trim().replace(/^W\//, ''));
  if (!kept.includes(tag)) return false;
  res.writeHead(304).end();
  return true;
}

const ELSEWHERE: PreviewAudience = {
  answered: (req, res, source) => isKept(req, res, previewFingerprint(source)),
  errorText: scrubInternalPaths,
};

const logger = { info: () => undefined, error: (message: string) => console.error(`[web] ${message}`) };

/** A browser that seeks or leaves ends the answer halfway. */
async function stream(res: ServerResponse, sending: Promise<void>): Promise<void> {
  await sending.catch((error: unknown) => {
    if (!isClientStreamAbort(error)) throw error;
    res.destroy();
  });
}

async function sendOriginal(call: WebCall, res: ServerResponse): Promise<void> {
  const { req } = call;
  const name = addressedName(call)!;
  const file = await fileOf(name);
  if (!file) throw notFound();
  if (isKept(req, res, await versionOf(name))) return;
  res.setHeader('X-OpenChatCut-Media-Authority', 'server');
  await stream(res, serveDiskFile(req, res, file));
}

function profileOf({ url }: WebCall): LightProfile {
  const profile = url.searchParams.get('profile') ?? '720p';
  if (profile === '720p' || profile === '1080p') return profile;
  throw new ApiError('invalid_request', 'profile must be 720p or 1080p.');
}

/** Never waits for a copy that is being made: the browser asks again. */
async function sendLightCopyState(call: WebCall, res: ServerResponse): Promise<void> {
  const name = forFfmpeg(queriedName(call)!);
  await versionOf(name);
  const profile = profileOf(call);
  const proxy = await lightCopy(name, profile, call.url.searchParams.get('force') === '1');
  const address = `/api/preview-proxy-file?src=${encodeURIComponent(UPLOADS + encodeURIComponent(name))}&profile=${profile}`;
  sendJson(res, 200, { proxy: proxy.status === 'ready' ? { ...proxy, previewSrc: address } : proxy });
}

async function sendLightCopy(call: WebCall, res: ServerResponse): Promise<void> {
  const name = queriedName(call)!;
  const profile = profileOf(call);
  const file = await lightCopyFile(name, profile);
  if (!file) throw new ApiError('not_found', 'There is no light copy of this file yet. /api/preview-proxy starts one.');
  if (isKept(call.req, res, `${await versionOf(name)}-${profile}`)) return;
  await stream(res, serveCachedFile(call.req, res, file));
}

/** Same file, same request, same name. Anything else gets a new one, so that no address changes its content. */
async function derivedName(name: string, request: object = {}): Promise<string> {
  const key = JSON.stringify([name, await versionOf(name), request]);
  return `web-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

async function normalize(call: WebCall, projectId: string | undefined, res: ServerResponse): Promise<void> {
  const name = forFfmpeg(namedInBody(call)!);
  const { preview, force, optimize, forceCfr, targetFps } = call.body as NormalizeRequestBody;
  const outputName = `${await derivedName(name, { force, optimize, forceCfr, targetFps })}.normalized.mp4`;
  if (projectId && !preview) await recordMedia(projectId, outputName);
  await normalizeUpload({
    req: call.req, res, name, src: String(call.body!.src), outputName, logger, errorText: scrubInternalPaths,
    body: { preview, force, optimize, forceCfr, targetFps },
  });
}

async function extractAudio(call: WebCall, projectId: string | undefined, res: ServerResponse): Promise<void> {
  const name = forFfmpeg(namedInBody(call)!);
  const stem = await derivedName(name);
  // Two that ask for the same file share one run.
  const lease = derivativeQueue.acquire(`extract-audio:${stem}`, () => (
    extractUploadAudio({ name, src: String(call.body!.src), stem }, logger.info)));
  const { status, body } = await lease.promise.finally(lease.release);
  if ('path' in body && projectId) await recordMedia(projectId, body.path.slice(UPLOADS.length));
  sendJson(res, status, body);
}

const probedName = ({ body }: WebCall) => uploadNameOfSource(String(body?.source ?? ''));

async function probe(call: WebCall, res: ServerResponse): Promise<void> {
  const name = probedName(call);
  // Without a name only an admin gets here: the source is a file of the program or a public address.
  if (name) await fileOf(name);
  const source = resolveProbeSource(name ? UPLOADS + forFfmpeg(name) : String(call.body!.source ?? ''));
  if ('error' in source) throw new ApiError('invalid_request', scrubInternalPaths(source.error));
  const found = await probeResolvedSource(source).catch((error: Error) => {
    logger.error(`[probe-media] ${error.message}`);
    throw new ApiError('invalid_request', scrubInternalPaths(error.message));
  });
  // ffprobe names the file as it lies on the server.
  sendJson(res, 200, { ok: true, probe: { ...found, format: { ...Object(found.format), filename: call.body!.source } } });
}

/** A project that has the file is found by authorize(), and what a route makes of the file goes to the same one. */
function making(
  path: RegExp,
  handle: (call: WebCall, projectId: string | undefined, res: ServerResponse) => Promise<void>,
): RoutePolicy {
  return {
    methods: ['POST'],
    path,
    json: true,
    authorize: (call) => projectsWith(call, namedInBody(call), 'upload'),
    handle: async (call, res) => handle(call, (await projectsWith(call, namedInBody(call), 'upload'))[0], res),
  };
}

/**
 * For server/web/routes.ts. Not here, because the web editor does without them: /upload in every form
 * (files come through create_upload and publish_upload) and what lists or deletes files of the library.
 */
export const mediaRoutes: readonly RoutePolicy[] = [
  { methods: READ, path: /^\/media\/uploads\/[^/]+$/, authorize: (call) => projectsWith(call, addressedName(call)), handle: sendOriginal },
  ...Object.entries(PREVIEW_HANDLERS).map(([route, handler]): RoutePolicy => ({
    methods: READ,
    path: new RegExp(`^/api/${route}$`),
    authorize: (call) => projectsWith(call, queriedName(call)),
    async handle(call, res) {
      const { req, url } = call;
      await fileOf(queriedName(call)!);
      // In the one spelling that was checked.
      url.searchParams.set('src', UPLOADS + encodeURIComponent(forFfmpeg(queriedName(call)!)));
      req.url = url.pathname + url.search;
      await stream(res, handler(req, res, logger.error, ELSEWHERE));
    },
  })),
  { methods: READ, path: /^\/api\/preview-proxy$/, authorize: (call) => projectsWith(call, queriedName(call)), handle: sendLightCopyState },
  { methods: READ, path: /^\/api\/preview-proxy-file$/, authorize: (call) => projectsWith(call, queriedName(call)), handle: sendLightCopy },
  making(/^\/api\/normalize-media$/, normalize),
  making(/^\/api\/extract-audio$/, extractAudio),
  {
    methods: ['POST'],
    path: /^\/api\/probe-media$/,
    json: true,
    authorize: (call) => (call.session.user.isAdmin && !probedName(call) ? [] : projectsWith(call, probedName(call))),
    handle: probe,
  },
];
