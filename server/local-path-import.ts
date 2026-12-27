// Agent-initiated local-path import (issue #84 Feature B). Unlike directory
// watches, which wait passively for files to appear, this runs a one-shot
// scan/import of explicitly requested paths. Local access is enabled by default;
// an explicit AGENT_IMPORT_ROOTS value optionally restricts it.
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstat, realpath, stat, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { approvals, placeOf, unreachableFolder } from './approved-folders.ts';
import { getKey } from './keystore.ts';
import { uploadReadDirs } from './media-dir.ts';
import { runtimeProfile } from './runtime-profile.ts';
import type {
  AgentPathImportRequest,
  AgentPathImportError,
  AgentPathImportResult,
  DirectoryImportedFile,
} from '../shared/directory-import.ts';
import { scanImportDirectory } from './directory-watch.ts';
import { clientErrorMessage } from './error-scrub.ts';
import {
  canonicalCurrentUploadDirectory,
  DIRECTORY_IMPORT_DEPENDENCIES,
  importDirectoryCandidate,
  isPathInside,
  type DirectoryCandidateRequest,
} from './directory-watch-import.ts';
import { localMediaImporter, type LocalMediaStorage } from './local-media-import.ts';

export const AGENT_IMPORT_ROOTS_KEY = 'AGENT_IMPORT_ROOTS';

function parseAuthorizedRoots(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function appendAgentImportRoot(raw: string, root: string): string {
  const clean = root.trim();
  if (!clean || /[\r\n,]/.test(clean)) throw new Error('所选目录名称不能包含逗号或换行符');
  return [...new Set([...parseAuthorizedRoots(raw), clean])].join(',');
}

/** Whether a requested path sits inside one of the configured import
 *  roots. Extracted for the check; uses the same containment semantics as
 *  watched folders. */
export function pathAllowedByRoots(roots: readonly string[], path: string): boolean {
  return roots.some((root) => isPathInside(root, path));
}

export function configuredRoots(): readonly string[] {
  return parseAuthorizedRoots(getKey(AGENT_IMPORT_ROOTS_KEY as never));
}

/** Whether a path is in the media library or around it. Who imports from there could get the files of every project. */
export function touchesLibrary(path: string): boolean {
  return [runtimeProfile().rootDir, ...uploadReadDirs()].some((folder) => isPathInside(folder, path) || isPathInside(path, folder));
}

/** AGENT_IMPORT_ROOTS, and on a server the folders that its operator approved for the web editor. */
export function authorizedRoots(): readonly string[] {
  return [...new Set([...configuredRoots(), ...approvals().map(placeOf).filter((place) => !touchesLibrary(place))])];
}

/** Whether the explicit allowlist is set. Browser-hosted routes demand it:
 *  the desktop app treats an empty value as "trust the person who installed
 *  this app", but a page load carries no operating-system folder grant, so an
 *  empty allowlist must refuse instead of exposing every path on the machine. */
export function agentImportRootsConfigured(): boolean {
  return authorizedRoots().length > 0;
}

/** Where browsing starts when no folder was asked for: the home folder, or the
 *  first allowed folder when the allowlist leaves the home folder out. */
export function defaultMediaDirectory(): string {
  const home = homedir();
  const roots = authorizedRoots();
  return roots.length && !pathAllowedByRoots(roots, home) ? roots[0]! : home;
}

async function canonicalRoots(roots: readonly string[]): Promise<string[]> {
  const resolved = await Promise.all(roots.map((root) => realpath(root).catch(() => null)));
  return resolved.filter((root): root is string => root !== null);
}

function outsideRootsError(path: string, roots: readonly string[]): AgentPathImportError {
  return {
    path,
    code: 'PATH_OUTSIDE_IMPORT_ROOTS',
    error: `该路径不在已添加的本地素材目录中。已添加的目录：${roots.join(', ')}`,
  };
}

/** For a path that cannot be opened: is it missing inside the roots? If a link on
 *  the way leads out of them, "missing" would tell the caller what exists there. */
async function failsInsideRoots(
  path: string,
  named: readonly string[],
  canonical: readonly string[],
): Promise<boolean> {
  let current = named.find((root) => isPathInside(root, path))!;
  // From the root down, so that a very long path costs no more than what exists of it.
  for (const name of relative(current, path).split(sep).filter(Boolean)) {
    current = join(current, name);
    const real = await realpath(current).catch(() => null);
    if (real === null) return !await lstat(current).then((info) => info.isSymbolicLink(), () => false);
    if (!pathAllowedByRoots(canonical, real)) return false;
  }
  return true;
}

/** The real path behind `path`, if it is inside `roots` (default: AGENT_IMPORT_ROOTS,
 *  where an empty setting allows every path; an empty `roots` allows none). */
export async function resolveAgentMediaPath(path: string, roots?: readonly string[]): Promise<string> {
  if (!isAbsolute(path) || path.includes('\0')) throw new Error('path must be an absolute local path');
  const approved = roots ?? authorizedRoots();
  if (!roots && !approved.length) return realpath(path);
  // The system would take the ".." of "link/../file" from where the link leads.
  const target = resolve(path);
  const away = await unreachableFolder(target);
  if (away !== null) throw Object.assign(new Error(`The server cannot open the folder "${away}". Its disk or NAS may be off.`), { code: 'IMPORT_ROOT_UNREACHABLE' });
  // Only the approved folder that the path is in is known to answer.
  const places = approvals().map(placeOf);
  const canonical = await canonicalRoots(approved.filter((root) => !places.includes(root) || isPathInside(root, target)));
  const named = [...approved, ...canonical].map((root) => resolve(root));
  if (pathAllowedByRoots(named, target)) {
    try {
      const canonicalPath = await realpath(target);
      if (pathAllowedByRoots(canonical, canonicalPath)) return canonicalPath;
    } catch (error) {
      if (await failsInsideRoots(target, named, canonical)) throw error;
    }
  }
  const { error, code } = outsideRootsError(path, approved);
  throw Object.assign(new Error(error), { code });
}

interface CandidatePlan {
  readonly path: string;
  readonly name: string;
  readonly root: string;
}

async function planCandidates(paths: readonly string[], roots?: readonly string[]): Promise<{
  candidates: CandidatePlan[];
  errors: AgentPathImportError[];
}> {
  const candidates: CandidatePlan[] = [];
  const errors: AgentPathImportError[] = [];
  for (const path of paths) {
    let canonicalPath: string;
    let info;
    try {
      canonicalPath = await resolveAgentMediaPath(path, roots);
      info = await stat(canonicalPath);
    } catch (error) {
      errors.push({ path, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error && 'code' in error && error.code === 'PATH_OUTSIDE_IMPORT_ROOTS'
          ? { code: 'PATH_OUTSIDE_IMPORT_ROOTS' as const } : {}),
      });
      continue;
    }
    if (info.isDirectory()) {
      try {
        const scanned = await scanImportDirectory(canonicalPath, {
          readdir: (dir) => readdir(dir, { withFileTypes: true }) as Promise<Dirent[]>,
        });
        for (const candidate of scanned) {
          candidates.push({ path: candidate.path, name: candidate.name, root: canonicalPath });
        }
      } catch (error) {
        errors.push({ path, error: error instanceof Error ? error.message : String(error) });
      }
    } else if (info.isFile()) {
      candidates.push({ path: canonicalPath, name: basename(path), root: dirname(canonicalPath) });
    } else {
      errors.push({ path, error: 'not a file or directory' });
    }
  }
  return { candidates, errors };
}

interface AgentPathImportOptions extends LocalMediaStorage {
  /** Approved roots for this import, in place of AGENT_IMPORT_ROOTS. */
  readonly roots?: readonly string[];
  /** Stops the import. It then removes what it made of the current file, and rejects. */
  readonly signal?: AbortSignal;
  /** Receives the path of each unsupported file, and of each duplicate with its content hash. */
  readonly onSkipped?: (path: string, duplicateHash?: string) => void;
  /** Receives what made a file fail, of which the result only has a text. */
  readonly onFailure?: (cause: unknown) => void;
}

/** One-shot import of agent-requested paths. Imported entries return without
 * importId; the browser side stamps the id when it converts to a pool asset. */
export async function importAgentPaths(
  request: AgentPathImportRequest,
  options: AgentPathImportOptions = {},
): Promise<AgentPathImportResult> {
  const { signal = new AbortController().signal } = options;
  const { candidates, errors } = await planCandidates(request.paths, options.roots);
  const imported: Array<Omit<DirectoryImportedFile, 'importId'>> = [];
  const unsupportedFiles: string[] = [];
  let duplicateCount = 0;
  const knownHashes = new Set(request.knownHashes);
  const pinnedUploadDirectory = await canonicalCurrentUploadDirectory();
  const dependencies = { ...DIRECTORY_IMPORT_DEPENDENCIES, importLocalMedia: localMediaImporter(options) };
  for (const candidate of candidates) {
    signal.throwIfAborted();
    // The candidate pipeline turns every probe/normalize/publish failure into a
    // bare "retry". Capture the underlying error so an unattended agent can see
    // why (codec, timeout, admission limit) instead of retrying blindly.
    let lastError: unknown;
    const candidateRequest: DirectoryCandidateRequest = {
      sourcePath: candidate.path,
      root: candidate.root,
      name: candidate.name,
      pinnedUploadDirectory,
      knownHashes,
      cancelled: () => signal.aborted,
      signal,
      reportError: (error) => { lastError = error; },
    };
    try {
      let result = await importDirectoryCandidate(candidateRequest, dependencies);
      // Retryable failures are often transient (a busy normalizer queue, a file
      // still being flushed); one sequential retry resolves most of them.
      if (result.status === 'retry') result = await importDirectoryCandidate(candidateRequest, dependencies);
      if (result.status === 'imported') {
        imported.push(result.prepared.file);
        knownHashes.add(result.prepared.file.contentHash);
      } else if (result.status === 'retry') {
        options.onFailure?.(lastError);
        errors.push({
          path: candidate.path,
          code: 'IMPORT_FAILED_RETRYABLE',
          error: lastError === undefined
            ? 'import failed and can be retried (the source changed or became unreadable during import)'
            : `import failed and can be retried: ${clientErrorMessage(lastError).slice(0, 600)}`,
        });
      } else if (result.status === 'unsupported') {
        unsupportedFiles.push(candidate.name);
        options.onSkipped?.(candidate.path);
      } else {
        duplicateCount += 1;
        if (result.status === 'duplicate') options.onSkipped?.(candidate.path, result.contentHash);
      }
    } catch (error) {
      signal.throwIfAborted();
      options.onFailure?.(error);
      errors.push({ path: candidate.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { imported, errors, unsupportedFiles, duplicateCount };
}

interface AgentPathImportGrantDependencies {
  readonly chooseRoot: (requestedPath: string) => Promise<string | null>;
  readonly readRoots: () => string;
  readonly writeRoots: (roots: string) => Promise<void>;
  readonly runImport?: typeof importAgentPaths;
}

export async function importAgentPathsWithGrant(
  request: AgentPathImportRequest,
  dependencies: AgentPathImportGrantDependencies,
): Promise<AgentPathImportResult> {
  const runImport = dependencies.runImport ?? importAgentPaths;
  const first = await runImport(request);
  const grant = first.imported.length === 0
    ? first.errors.find((error) => error.code === 'IMPORT_ROOTS_NOT_CONFIGURED'
      || error.code === 'PATH_OUTSIDE_IMPORT_ROOTS')
    : undefined;
  if (!grant) return first;
  const root = await dependencies.chooseRoot(grant.path);
  if (!root) return first;
  await dependencies.writeRoots(appendAgentImportRoot(dependencies.readRoots(), root));
  return runImport(request);
}
