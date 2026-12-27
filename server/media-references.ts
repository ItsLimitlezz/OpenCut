import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isKnownAway, leavesApprovedFolder } from './approved-folders.ts';

const REFERENCE_VERSION = 1;
const MAX_MANIFEST_BYTES = 8 * 1024;
export const MEDIA_REFERENCE_DIRECTORY = '.references';

export interface RecordedMediaSource {
  readonly sourcePath: string;
  /** What the file was when it was imported, to recognise it after it moved. Older references do not have it. */
  readonly sizeBytes?: number;
  readonly sha256?: string;
}

interface MediaReferenceRecord extends RecordedMediaSource {
  readonly version: 1;
  readonly createdAt: string;
}

export interface ListedMediaReference {
  readonly name: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export function mediaReferenceManifestPath(directory: string, name: string): string {
  return join(directory, MEDIA_REFERENCE_DIRECTORY, `${name}.json`);
}

function readMediaReference(directory: string, name: string): MediaReferenceRecord | null {
  const manifest = mediaReferenceManifestPath(directory, name);
  try {
    const info = statSync(manifest);
    if (!info.isFile() || info.size > MAX_MANIFEST_BYTES) return null;
    const value = JSON.parse(readFileSync(manifest, 'utf8')) as Partial<MediaReferenceRecord>;
    if (value.version !== REFERENCE_VERSION || typeof value.sourcePath !== 'string') return null;
    if (!isAbsolute(value.sourcePath)) return null;
    return {
      version: REFERENCE_VERSION,
      sourcePath: value.sourcePath,
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
      ...(typeof value.sizeBytes === 'number' ? { sizeBytes: value.sizeBytes } : {}),
      ...(typeof value.sha256 === 'string' && value.sha256 ? { sha256: value.sha256 } : {}),
    };
  } catch {
    return null;
  }
}

export async function registerMediaReference(
  directory: string,
  name: string,
  sourcePath: string,
  sha256?: string,
): Promise<void> {
  const canonicalSource = await realpath(sourcePath);
  const info = await stat(canonicalSource);
  if (!info.isFile()) throw new Error('local media source must be a file');
  await writeMediaReference(directory, name, { sourcePath: canonicalSource, sizeBytes: info.size, sha256 });
}

/** Record a source as it is given. It may be missing, as after a restore on another machine. */
export async function writeMediaReference(directory: string, name: string, source: RecordedMediaSource): Promise<void> {
  const references = join(directory, MEDIA_REFERENCE_DIRECTORY);
  const manifest = mediaReferenceManifestPath(directory, name);
  const temporary = join(references, `.${name}.${randomUUID()}.tmp`);
  const record: MediaReferenceRecord = {
    version: REFERENCE_VERSION,
    ...source,
    createdAt: new Date().toISOString(),
  };
  await mkdir(references, { recursive: true, mode: 0o700 });
  await writeFile(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    await rename(temporary, manifest);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function resolveMediaReference(directory: string, name: string): string | null {
  const sourcePath = readMediaReference(directory, name)?.sourcePath;
  if (!sourcePath || isKnownAway(sourcePath) || !existsSync(sourcePath)) return null;
  try {
    const canonical = realpathSync(sourcePath);
    if (leavesApprovedFolder(sourcePath, canonical)) return null;
    return statSync(canonical).isFile() ? canonical : null;
  } catch {
    return null;
  }
}

export function hasMediaReference(directory: string, name: string): boolean {
  return readMediaReference(directory, name) !== null;
}

/** The source path a reference recorded, whether or not that file is still there. */
export function recordedMediaReferenceSource(directory: string, name: string): string | null {
  return recordedMediaSource(directory, name)?.sourcePath ?? null;
}

/** The same with what is known about the file. */
export function recordedMediaSource(directory: string, name: string): RecordedMediaSource | null {
  return readMediaReference(directory, name);
}

/** The names of all references in a directory, broken ones included. */
export async function mediaReferenceNames(directory: string): Promise<string[]> {
  const entries = await readdir(join(directory, MEDIA_REFERENCE_DIRECTORY)).catch(() => [] as string[]);
  return entries.filter((entry) => entry.endsWith('.json')).map((entry) => entry.slice(0, -'.json'.length));
}

export async function deleteMediaReference(directory: string, name: string): Promise<boolean> {
  try {
    await unlink(mediaReferenceManifestPath(directory, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function listMediaReferences(directory: string): Promise<ListedMediaReference[]> {
  const listed: ListedMediaReference[] = [];
  for (const name of await mediaReferenceNames(directory)) {
    const record = readMediaReference(directory, name);
    if (!record) continue;
    const [sourceInfo, manifestInfo] = await Promise.all([
      stat(record.sourcePath).catch(() => null),
      stat(mediaReferenceManifestPath(directory, name)).catch(() => null),
    ]);
    listed.push({
      name,
      bytes: sourceInfo?.isFile() ? sourceInfo.size : 0,
      mtimeMs: manifestInfo?.mtimeMs ?? 0,
    });
  }
  return listed;
}
