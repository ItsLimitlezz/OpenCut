// Imports into a project's media pool. Everything slow happens on files, before the
// edit starts; the edit itself only adds the finished entries at the exact revision.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { basename, join, parse, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { importLocalPaths } from '../../src/agent/tools/agent-path-import-tools.ts';
import { isPathInside } from '../directory-watch-import.ts';
import { authorizedRoots, importAgentPaths, resolveAgentMediaPath } from '../local-path-import.ts';
import { uploadDir } from '../media-dir.ts';
import { MEDIA_REFERENCE_DIRECTORY } from '../media-references.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { recordMedia } from '../web/media-access.ts';
import { ApiError, serviceStopping, type JsonObject, type Principal } from './contract.ts';
import { entriesOf, recordStore, type StoredRecord } from './records.ts';
import { RECORD_ID } from './schema.ts';
import { applyEdit, requireRevision } from './transaction.ts';

const OUTSIDE = 'This path is not inside an approved media root. list_media without a path shows the roots.';
const UNREADABLE_MEDIA = 'The service could not import this file. It may be damaged, still being written, in a format the service cannot decode, or too large for the free disk space.';
const UNSUPPORTED = 'Files of this type cannot be imported.';
const UNREADABLE = 'The service could not read this. It may be a special file, a folder it has no permission for, or a folder with too much in it to import at once.';

const STOP_WAIT_MS = 5000;
/** Imports that are running, each with the way to stop it. */
const running = new Map<AbortController, Promise<unknown>>();

interface AssetName {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
}

export interface ImportResult extends JsonObject {
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly changed: boolean;
  readonly imported: readonly AssetName[];
  /** Files whose exact content the project already had, with the asset that has it. */
  readonly duplicates: ReadonlyArray<AssetName & { readonly path: string }>;
  readonly unsupportedFiles: readonly string[];
  readonly errors: ReadonlyArray<{ readonly path: string; readonly error: string }>;
}

/** Why a path could not be opened, without the system's own text, which names host
 *  paths. An error without a code is a defect and is thrown on. */
export function mediaPathError(error: unknown): ApiError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === undefined) throw error;
  if (code === 'PATH_OUTSIDE_IMPORT_ROOTS') return new ApiError('forbidden', OUTSIDE);
  if (code === 'IMPORT_ROOT_UNREACHABLE') return new ApiError('unavailable', (error as Error).message);
  if (code === 'ENOTDIR') return new ApiError('invalid_request', 'This path leads to a file, not a folder.');
  return new ApiError('not_found', 'There is no file or folder at this path that the service can read.');
}

interface ImportInput {
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly paths: readonly string[];
  readonly principal: Principal;
  readonly uploadFolder?: string;
}

/**
 * Import files into the project's media pool at expectedRevision. Files in the approved
 * media roots stay where they are. With `uploadFolder` only that folder is allowed, and
 * the library stores the files itself, so that the folder can go afterwards.
 */
export function importFiles(input: ImportInput): Promise<ImportResult> {
  return untilStopped((signal) => runImport(input, signal));
}

/** Runs `start` with a signal that comes when the service stops, which waits for it. */
export async function untilStopped<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const work = start(controller.signal);
  running.set(controller, work);
  try {
    return await work;
  } finally {
    running.delete(controller);
  }
}

/** End the running imports. One whose files are ready still adds them; the others remove what they made. */
export async function stopImports(): Promise<void> {
  for (const controller of running.keys()) controller.abort();
  await Promise.race([Promise.allSettled(running.values()), delay(STOP_WAIT_MS, undefined, { ref: false })]);
}

/** What a running import has put into the upload directory, before its edit adds it to the project. */
interface ImportFiles extends StoredRecord {
  /** The new name of each file. Whatever is made of a file starts with the same UUID. */
  readonly storedNames: readonly string[];
}

const uuidOf = (storedName: string) => parse(storedName).name;

const imports = recordStore<ImportFiles>('imports', ({ storedNames, ...rest }) => (
  Array.isArray(storedNames) && storedNames.every((name) => typeof name === 'string' && RECORD_ID.test(uuidOf(name)))
    ? { ...rest, storedNames } as unknown as ImportFiles
    : null
));

/** The files that neither the project nor one of its versions uses. */
async function unusedOf({ projectId, storedNames }: ImportFiles): Promise<readonly string[]> {
  const entries = await Promise.all(['project', 'versions'].map((kind) => getStoredEntry(`${kind}:${projectId}`)));
  const documents = JSON.stringify(entries);
  return storedNames.filter((name) => !documents.includes(uuidOf(name)));
}

/** End an import. `unwanted` are its files that did not become part of the project. */
async function settle(
  { id, projectId }: ImportFiles,
  unwanted: Promise<readonly string[]> | readonly string[],
): Promise<void> {
  try {
    const uuids = (await unwanted).map(uuidOf);
    for (const folder of uuids.length ? [uploadDir(), join(uploadDir(), MEDIA_REFERENCE_DIRECTORY)] : []) {
      // The name of an unfinished file has a dot before the UUID.
      const left = (await entriesOf(folder)).filter((name) => uuids.some((uuid) => name.replace(/^\./, '').startsWith(uuid)));
      await Promise.all(left.map((name) => rm(join(folder, name), { force: true })));
    }
    await imports.remove(projectId, id);
  } catch (error) {
    console.error('[headless] could not tidy up after an import. The next start of the service tries again:', error);
  }
}

export interface PublishedFile {
  readonly src: string;
  readonly contentHash: string;
  readonly name: string;
  /** Size, length and kind of the file, as DirectoryImportedFile has them. */
  readonly metadata: JsonObject;
}

interface FileToStore {
  readonly projectId: string;
  readonly path: string;
  /** The only folder that the file may be in. */
  readonly root: string;
  /** What is known of the content already. */
  readonly sha256?: string;
}

interface PublishRequest extends FileToStore {
  /** Put the file itself into the library. Otherwise it stays where it is, and the library only refers to it. */
  readonly store: boolean;
  /** Content that the project has. It is not published again. */
  readonly knownHashes?: readonly string[];
  /** Whoever asked may give up. */
  readonly signal?: AbortSignal;
  /** Is told why it failed, for a better answer than the error that is thrown. */
  readonly onFailure?: (cause: unknown) => void;
}

const noFiles = (projectId: string): ImportFiles => ({ id: randomUUID(), projectId, createdAt: Date.now(), storedNames: [] });

/** Null for content that the project has. `onStore` hears of everything that this puts into the library, before it is there. */
async function storeFile(
  { projectId, path, root, store, sha256, knownHashes = [], onFailure }: PublishRequest,
  onStore: (storedName: string) => Promise<void>, signal: AbortSignal,
): Promise<{ readonly storedName: string; readonly file: PublishedFile } | null> {
  const { imported: [stored], errors, duplicateCount } = await importAgentPaths({ paths: [path], projectId, knownHashes }, {
    roots: [root], store, signal, onFailure, onStore,
  }).catch((error: unknown) => { throw signal.aborted ? serviceStopping() : error; });
  if (duplicateCount) return null;
  if (!stored) {
    console.error(`[headless] could not publish ${path}: ${errors[0]?.error}`);
    throw new ApiError('import_failed', errors.length ? UNREADABLE_MEDIA : UNSUPPORTED);
  }
  const { src, contentHash, name, ...metadata } = stored;
  return { storedName: stored.storedName, file: { src, contentHash: contentHash || sha256 || '', name, metadata } };
}

/**
 * Put a file into the media library, always under a new name, and leave the project alone: the editor that
 * asked for it adds it to its own copy. Until then only a record says who may read it. Null for known content.
 */
export function publishFile(request: PublishRequest): Promise<PublishedFile | null> {
  const { projectId } = request;
  return untilStopped(async (stopping) => {
    const signal = request.signal ? AbortSignal.any([request.signal, stopping]) : stopping;
    let files = noFiles(projectId);
    let kept: string | undefined;
    try {
      const stored = await storeFile(request, async (name) => {
        files = { ...files, storedNames: [...files.storedNames, name] };
        await imports.write(files);
      }, signal);
      if (!stored) return null;
      const { storedName, file } = stored;
      await recordMedia(projectId, storedName);
      await recordMedia(projectId, file.src.slice('/media/uploads/'.length));
      signal.throwIfAborted(); // Nobody would add it to the project.
      kept = storedName;
      return file;
    } finally {
      // What a failed first try left goes. The record too: a restart would remove what no project uses.
      // A converted file has the UUID of its original and another ending, and both stay.
      await settle(files, files.storedNames.filter((name) => !kept?.startsWith(uuidOf(name))));
    }
  });
}

/** Store the file and let `add` put it into the project. If that does not happen, the file goes again, even after a crash. */
export function addFile<T>(input: FileToStore, signal: AbortSignal, add: (file: PublishedFile) => Promise<T>): Promise<T> {
  return untilStopped(async (stopped) => {
    let files = noFiles(input.projectId);
    try {
      const stored = await storeFile({ ...input, store: true }, async (name) => {
        files = { ...files, storedNames: [...files.storedNames, name] };
        await imports.write(files);
      }, AbortSignal.any([stopped, signal]));
      return await add(stored!.file);
    } finally {
      await settle(files, unusedOf(files));
    }
  });
}

/** End the imports that a killed service had not finished. */
export async function recoverImports(): Promise<void> {
  for (const projectId of await imports.projectIds()) {
    for (const files of await imports.list(projectId)) await settle(files, unusedOf(files));
  }
}

async function runImport(
  { projectId, expectedRevision, paths, principal, uploadFolder }: ImportInput,
  signal: AbortSignal,
): Promise<ImportResult> {
  const { doc } = await requireRevision(projectId, expectedRevision);
  const approved = uploadFolder === undefined ? authorizedRoots() : [uploadFolder];
  const errors: Array<{ path: string; error: string }> = [];
  const requested = new Map<string, string>();
  // The client sees a file under the path it asked for, not where a link leads. The
  // folder of an upload is not its business either.
  const fail = (path: string, error: string) => errors.push({ path: uploadFolder ? basename(path) : path, error });
  for (const path of paths) {
    try {
      requested.set(await resolveAgentMediaPath(path, approved), path);
    } catch (error) {
      fail(path, mediaPathError(error).message);
    }
  }

  /** A file at or below a requested path, under the name the client used. */
  const asRequested = (path: string): string => {
    const [canonical, asked] = [...requested].find(([root]) => isPathInside(root, path)) ?? [path, path];
    return uploadFolder ? basename(path) : join(asked, relative(canonical, path));
  };

  let files = noFiles(projectId);
  const unsupportedFiles: string[] = [];
  const duplicateFiles: Array<{ path: string; contentHash: string }> = [];
  let imported: readonly AssetName[] = [];
  try {
    const prepared = await importAgentPaths({
      paths: [...requested.values()],
      projectId,
      knownHashes: doc.assets.flatMap((asset) => asset.sourceContentHash ?? []),
    }, {
      roots: approved,
      store: uploadFolder !== undefined,
      signal,
      onStore: async (name) => {
        files = { ...files, storedNames: [...files.storedNames, name] };
        await imports.write(files);
      },
      onSkipped: (file, contentHash) => {
        const path = asRequested(file);
        if (contentHash === undefined) unsupportedFiles.push(path);
        else duplicateFiles.push({ path, contentHash });
      },
    }).catch((error: unknown) => { throw signal.aborted ? serviceStopping() : error; });
    for (const { path, code, error } of prepared.errors) {
      console.error(`[headless] could not import ${path}: ${error}`);
      fail(asRequested(path), code === 'IMPORT_FAILED_RETRYABLE' ? UNREADABLE_MEDIA : UNREADABLE);
    }
    if (!prepared.imported.length && !duplicateFiles.length && (errors.length || unsupportedFiles.length)) {
      const [reason, ...others] = [
        ...errors.map(({ path, error }) => `${path}: ${error}`),
        ...unsupportedFiles.map((path) => `${path}: ${UNSUPPORTED}`),
      ];
      throw new ApiError(
        'import_failed',
        `Nothing could be imported. ${reason}${others.length ? ` The details name ${others.length} more.` : ''}`,
        { errors, unsupportedFiles },
      );
    }

    const { previousRevision, revision, changed } = await applyEdit({
      projectId,
      expectedRevision,
      principal,
      importsMedia: true,
      steps: [{ tool: 'import_assets', args: { paths: [...requested.values()] } }],
      executeTool: async (tool, args, context) => {
        const result = await importLocalPaths(tool, args, context, {
          importAgentPaths: async () => ({ ...prepared, errors: [] }),
        });
        imported = (result.imported as AssetName[]).map(({ id, name, kind }) => ({ id, name, kind }));
        return result;
      },
    });
    await settle(files, unusedOf(files)); // What a failed first try or a file that did not work left.
    const assets = new Map<string | undefined, AssetName>(doc.assets.map((asset) => [asset.sourceContentHash, asset]));
    prepared.imported.forEach(({ contentHash }, index) => assets.set(contentHash, imported[index]!));
    const duplicates = duplicateFiles.map(({ path, contentHash }) => {
      const { id, name, kind } = assets.get(contentHash)!;
      return { path, id, name, kind };
    });
    return { projectId, previousRevision, revision, changed, imported, duplicates, unsupportedFiles, errors };
  } catch (error) {
    // Only an ApiError is a certain refusal. After anything else the project may have the files.
    await settle(files, error instanceof ApiError ? files.storedNames : unusedOf(files));
    throw error;
  }
}
