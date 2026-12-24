// Finds media that was imported from a place where it is no longer, for example after a move to another
// server. Names and folders may be different: a file counts when it has the recorded size and checksum.
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { sha256File } from '../../shared/node-content-hash.ts';
import { registerMediaReference, type RecordedMediaSource } from '../media-references.ts';
import { ApiError } from '../headless/contract.ts';
import { isInPlace, libraryMedia } from './library.ts';

export interface RelinkRequest {
  /** Searched with everything below it. */
  readonly folder: string;
  /** Without it, nothing is written. */
  readonly apply: boolean;
  /** Also accept the only file with the same size, or the same name if not even the size is known, when no checksum was recorded. */
  readonly acceptUnverified: boolean;
}

interface BrokenOriginal {
  readonly name: string;
  readonly sourcePath: string;
}

export interface RelinkReport {
  readonly found: ReadonlyArray<BrokenOriginal & { readonly path: string }>;
  /** No checksum was recorded for these, so somebody has to say whether the file is the right one. */
  readonly unverified: ReadonlyArray<BrokenOriginal & { readonly candidates: readonly string[] }>;
  readonly notFound: readonly BrokenOriginal[];
  readonly applied: boolean;
}

interface FoundFile {
  readonly path: string;
  readonly size: number;
}

/** Adds to one list, because a folder can have more files than a call can have arguments. */
async function filesIn(folder: string, files: FoundFile[] = []): Promise<FoundFile[]> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    // A folder that cannot be read, such as lost+found, or a file that has just been removed does not end the search.
    if (entry.isDirectory()) await filesIn(path, files).catch(() => undefined);
    else if (entry.isFile()) await stat(path).then(({ size }) => files.push({ path, size }), () => undefined);
  }
  return files;
}

export async function relinkMedia({ folder, apply, acceptUnverified }: RelinkRequest): Promise<RelinkReport> {
  const files = await filesIn(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    throw new ApiError('invalid_request', `${folder} is not a folder. Give the folder that has the media.`);
  });
  const hashes = new Map<string, string>();
  const hashOf = async (path: string) => {
    const hash = hashes.get(path) ?? await sha256File(path);
    hashes.set(path, hash);
    return hash;
  };

  async function search({ sourcePath, sizeBytes, sha256 }: RecordedMediaSource): Promise<{ readonly path?: string; readonly candidates: readonly string[] }> {
    const sameName = ({ path }: FoundFile) => basename(path) === basename(sourcePath);
    const candidates = files
      .filter((file) => (sizeBytes === undefined ? sameName(file) : file.size === sizeBytes))
      .sort((left, right) => Number(sameName(right)) - Number(sameName(left)))
      .map(({ path }) => path);
    if (sha256 === undefined) return { candidates };
    for (const path of candidates) if (await hashOf(path) === sha256) return { path, candidates: [] };
    return { candidates: [] };
  }

  const found: Array<BrokenOriginal & { path: string }> = [];
  const unverified: Array<BrokenOriginal & { candidates: readonly string[] }> = [];
  const notFound: BrokenOriginal[] = [];
  for (const [name, { folder: uploads, ...source }] of (await libraryMedia()).originals) {
    if (await isInPlace(source)) continue;
    const broken = { name, sourcePath: source.sourcePath };
    const { path: verified, candidates } = await search(source);
    const path = verified ?? (acceptUnverified && candidates.length === 1 ? candidates[0] : undefined);
    if (path !== undefined) {
      if (apply) await registerMediaReference(uploads, name, path, source.sha256 ?? await hashOf(path));
      found.push({ ...broken, path });
    } else if (candidates.length) unverified.push({ ...broken, candidates });
    else notFound.push(broken);
  }
  return { found, unverified, notFound, applied: apply };
}
