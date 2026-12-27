// Media for a project without a trip through the browser: from an approved folder of the server, such as one of
// a NAS. The file stays where it is and the library only refers to it, as with import_assets. The editor then adds
// it to its own copy of the project. What comes from a link goes through ../plugins/import-url-route.ts.
import { constants } from 'node:fs';
import { access, opendir, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { basename, dirname, relative, sep } from 'node:path';
import type { ServerImportLine, ServerImportReason, ServerMediaFile, ServerMediaScan } from '../../shared/hosted-editor.ts';
import { DirectoryScanLimitError } from '../../shared/directory-scan.ts';
import { scanImportDirectory } from '../directory-scan.ts';
import { directoryMediaKind } from '../directory-watch-import.ts';
import { ApiError, serviceStopping } from '../headless/contract.ts';
import { projectExists, storageFailure, toApiError } from '../headless/dispatch.ts';
import { publishFile, type PublishedFile, untilStopped } from '../headless/media-import.ts';
import { preparePreviews } from '../headless/previews.ts';
import { touchesLibrary } from '../local-path-import.ts';
import type { WebCall } from './contract.ts';
import { requireReachable, resolveApproved } from './folders.ts';

const MAX_PATHS = 500;
/** So that no browser and no proxy on the way takes the connection for dead. */
const SIGN_OF_LIFE_MS = 5000;

const failed = (reason: ServerImportReason, message: string) => new ApiError('import_failed', message, { reason });
const UNREADABLE = 'The server may not read this file. Let the user with the number 1000 read it.';
const FULL = 'The server does not have enough free disk space for this file.';

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const invalid = (message: string) => new ApiError('invalid_request', message);

/** The media of the server itself may be in an approved folder. To import from there would mix the projects. */
function requireOutsideLibrary(path: string): void {
  if (touchesLibrary(path)) throw new ApiError('forbidden', 'The server keeps the media of its projects here. Choose another folder.', { reason: 'library' });
}

const asAway = (error: unknown) => (
  error instanceof ApiError && error.code === 'unavailable' ? new ApiError(error.code, error.message, { reason: 'away' }) : error);
const resolveFile = (folder: string, path: string) => resolveApproved(folder, path).catch((error: unknown) => { throw asAway(error); });

/** What a person can do about a failure. `cause` is what happened, and `path` where. */
async function explained(cause: unknown, path?: string): Promise<unknown> {
  if (path) await requireReachable(path).catch((error: unknown) => { throw asAway(error); });
  const { code, message } = Object(cause) as { code?: unknown; message?: unknown };
  if (storageFailure(cause) === 'storage_full' || code === 'NORMALIZE_INSUFFICIENT_SPACE' || /no space left on device/i.test(String(message))) {
    return new ApiError('storage_full', FULL);
  }
  if (code === 'EACCES' || code === 'EPERM') return failed('unreadable', UNREADABLE);
  if (code === 'ENOENT') return new ApiError('not_found', 'This file is not there any more.');
  return cause;
}

// ── Finding the files ───────────────────────────────────────────────────────

/** Like opendir, but a folder below the chosen one that is closed to the server does not end the scan. */
async function* entriesIn(folder: string, root: string, onUnreadable: () => void) {
  try {
    for await (const entry of await opendir(folder)) if (!entry.name.includes('\ufffd')) yield entry;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (folder === root || (code !== 'EACCES' && code !== 'EPERM')) throw error;
    onUnreadable();
  }
}

export async function scanServerMedia(folder: string, paths: readonly string[], signal: AbortSignal): Promise<ServerMediaScan> {
  const files: ServerMediaFile[] = [];
  let unsupported = 0;
  let unreadable = 0;
  const top = await resolveFile(folder, '');
  for (const path of paths) {
    const chosen = await resolveFile(folder, path);
    requireOutsideLibrary(chosen);
    try {
      const info = await stat(chosen);
      if (!info.isDirectory()) {
        const plain = path.split('/').filter((part) => part && part !== '.').join('/');
        // Under the name that was chosen, which may be that of a link.
        files.push({ path: plain, name: basename(plain), folders: [], size: info.size, modifiedAt: info.mtimeMs });
        continue;
      }
      const found = await scanImportDirectory(chosen, {
        readdir: async () => [], iterateEntries: (below) => entriesIn(below, chosen, () => { unreadable += 1; }),
      }, () => signal.aborted);
      const name = chosen === top ? folder : basename(chosen);
      for (const candidate of found) {
        if (!directoryMediaKind(candidate.name)) {
          unsupported += 1;
          continue;
        }
        const at = await stat(candidate.path).catch(() => null);
        if (!at) continue; // Gone since.
        const below = relative(chosen, dirname(candidate.path)).split(sep).filter(Boolean);
        files.push({ path: relative(top, candidate.path), name: candidate.name, folders: [name, ...below], size: at.size, modifiedAt: at.mtimeMs });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof DirectoryScanLimitError) throw new ApiError('payload_too_large', error.message, { limit: error.limit, limitKind: error.kind });
      const cause = await explained(error, chosen);
      throw cause instanceof ApiError && cause.details?.reason === 'unreadable'
        ? failed('unreadable', 'The server may not open this folder. Let the user with the number 1000 read it.') : cause;
    }
  }
  return { files, unsupported, unreadable };
}

/** Aborted once the browser hangs up. */
function hangUpSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

export async function handleServerMediaScan({ body }: WebCall, res: ServerResponse): Promise<void> {
  const { folder, paths } = body ?? {};
  if (!isText(folder) || !Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS
    || !paths.every((path) => typeof path === 'string' && path.length <= 4096)) {
    throw invalid(`folder and up to ${MAX_PATHS} paths in it are needed.`);
  }
  const scan = await scanServerMedia(folder, paths as string[], hangUpSignal(res));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(scan));
}

// ── Importing one ───────────────────────────────────────────────────────────

interface Importing {
  readonly projectId: string;
  readonly knownHashes: readonly string[];
  readonly signal: AbortSignal;
}

async function publish({ signal, ...importing }: Importing, path: string): Promise<PublishedFile | null> {
  let cause: unknown;
  try {
    return await publishFile({ ...importing, signal, path, root: dirname(path), store: false, onFailure: (error) => { cause = error; } });
  } catch (error) {
    if (signal.aborted) throw error;
    const reason = cause === undefined ? error : await explained(cause, path);
    if (reason instanceof ApiError && reason !== error) throw reason;
    throw error instanceof ApiError && error.code === 'import_failed' ? failed('broken', error.message) : error;
  }
}

async function fromFolder(importing: Importing, folder: string, path: string): Promise<PublishedFile | null> {
  const file = await resolveFile(folder, path);
  requireOutsideLibrary(file);
  try {
    if (!(await stat(file)).isFile()) throw invalid('This is not a file.');
    if (!directoryMediaKind(file)) throw failed('unsupported', 'Files of this type cannot be imported.');
    await access(file, constants.R_OK);
  } catch (error) {
    throw await explained(error, file);
  }
  return publish(importing, file);
}

export async function handleServerImport({ body }: WebCall, res: ServerResponse): Promise<void> {
  const { projectId, knownHashes, folder, path } = body ?? {};
  if (!isText(folder) || !isText(path)) throw invalid('folder and path are needed.');
  if (!isText(projectId)) throw invalid('projectId is needed.');
  if (!Array.isArray(knownHashes) || !knownHashes.every((hash) => typeof hash === 'string' && /^[\da-f]{64}$/.test(hash))) throw invalid('knownHashes must be SHA-256 hashes.');
  if (!await projectExists(projectId)) throw new ApiError('not_found', `No project ${projectId}.`);

  const hungUp = hangUpSignal(res);
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
  const say = (line: ServerImportLine) => { if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`); };
  const alive = setInterval(() => say({ isWorking: true }), SIGN_OF_LIFE_MS);
  say({ isWorking: true });
  try {
    const published = await untilStopped(async (stopping) => {
      const signal = AbortSignal.any([hungUp, stopping]);
      return fromFolder({ projectId, signal, knownHashes: knownHashes as string[] }, folder, path).catch((error: unknown) => { throw stopping.aborted ? serviceStopping() : error; });
    });
    if (published) void preparePreviews([published.src.slice('/media/uploads/'.length)], '720p');
    say(published ? { published: { ...published } } : { duplicate: true });
  } catch (error) {
    if (hungUp.aborted) return;
    const { code, message, details } = toApiError(error, 'import from the server');
    say({ code, error: message, ...(details?.reason ? { reason: details.reason as ServerImportReason } : {}) });
  } finally {
    clearInterval(alive);
    res.end();
  }
}
