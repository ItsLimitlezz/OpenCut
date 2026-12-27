// Files a client sends in chunks. Each upload keeps its bytes in a folder of its own,
// so that an import sees the client's file name, until the library takes them over. The
// record is the truth about how much arrived; bytes in the file beyond that count as
// never sent.
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256File } from '../../shared/node-content-hash.ts';
import { directoryMediaKind } from '../directory-watch-import.ts';
import { isSafeUploadName } from '../media-dir.ts';
import { readNormalizeDestinationSpace } from '../media-normalization-space.ts';
import { linkOrCopyFile, syncDirectory } from '../plugins/project-store-durable.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { actorOf, ApiError, UPLOAD_CHUNK_BYTES, type Actor, type Principal } from './contract.ts';
import { withLock } from './lock.ts';
import { importFiles, publishFile, type ImportResult, type PublishedFile } from './media-import.ts';
import { recordStore, removeLeftover, removeUnrecordedFiles, type StoredRecord } from './records.ts';

export interface Upload extends StoredRecord {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  /** ready: every byte arrived and matched its checksum. imported: the library has the file. */
  readonly status: 'receiving' | 'ready' | 'imported';
  readonly updatedAt: number;
  readonly createdBy: Actor;
  /** Set once the upload is complete. */
  readonly sha256?: string;
  /** The service made this file for money, so it does not expire before it is imported. */
  readonly paid?: true;
  /** Set when the library has the file without the project using it yet. */
  readonly published?: PublishedFile;
}

const MAX_NAME_BYTES = 200;
const MAX_UNFINISHED = 32;
const RESERVED_DISK_BYTES = 1024 ** 3;
const EXPIRES_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

export const uploads = recordStore<Upload>('uploads', (value) => (
  typeof value.fileName === 'string' && isSafeUploadName(value.fileName)
  && isCount(value.sizeBytes) && isCount(value.receivedBytes)
  && ['receiving', 'ready', 'imported'].includes(value.status as string)
  && isCount(value.createdAt) && isCount(value.updatedAt)
    ? value as unknown as Upload
    : null
));

function folderOf({ projectId, id }: Upload): string {
  return join(uploads.directory(projectId), id);
}

function fileOf(upload: Upload): string {
  return join(folderOf(upload), upload.fileName);
}

export async function requireUpload(projectId: string, uploadId: string): Promise<Upload> {
  const upload = await uploads.read(projectId, uploadId);
  if (!upload) throw new ApiError('not_found', `No upload ${uploadId} in this project.`);
  return upload;
}

/** Run `work` alone on this upload, with its current record. */
function withUpload<T>(
  projectId: string,
  uploadId: string,
  work: (upload: Upload) => Promise<T>,
): Promise<T> {
  return withLock(`upload:${uploadId}`, async () => work(await requireUpload(projectId, uploadId)));
}

/** Record first: if this stops halfway, recoverUploads finds a folder nobody owns. */
async function removeUpload(upload: Upload): Promise<void> {
  await uploads.remove(upload.projectId, upload.id);
  await removeLeftover(folderOf(upload));
}

const isUnfinished = (upload: Upload): boolean => upload.status === 'receiving';
const isExpired = (upload: Upload): boolean => !(upload.paid && upload.status === 'ready') && upload.updatedAt + EXPIRES_AFTER_MS <= Date.now();

async function allUploads(): Promise<Upload[]> {
  const perProject = await Promise.all((await uploads.projectIds()).map((id) => uploads.list(id)));
  return perProject.flat();
}

/** One that cannot be removed does not keep the others, nor a new upload. */
export async function removeExpiredUploads(): Promise<void> {
  for (const { projectId, id } of (await allUploads()).filter(isExpired)) {
    await withLock(`upload:${id}`, async () => {
      const current = await uploads.read(projectId, id);
      if (current && isExpired(current)) await removeUpload(current);
    }).catch((error: unknown) => console.error(`[headless] could not remove expired upload ${id}:`, error));
  }
}

export async function createUpload(input: {
  readonly projectId: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly principal: Principal;
}): Promise<Upload> {
  const { projectId, fileName, sizeBytes, principal } = input;
  if (!isSafeUploadName(fileName) || /\p{Cc}/u.test(fileName) || Buffer.byteLength(fileName) > MAX_NAME_BYTES) {
    throw new ApiError(
      'invalid_request',
      `fileName must be one plain file name of at most ${MAX_NAME_BYTES} bytes, without folders, control characters or a leading dot.`,
    );
  }
  if (!directoryMediaKind(fileName)) {
    throw new ApiError('unsupported_media_type', 'This file type cannot be imported. Send a video, audio or image file with its usual extension.');
  }
  // One at a time, so that two uploads cannot both claim the last free space.
  return withLock('uploads:create', async () => {
    await removeExpiredUploads();
    const unfinished = (await allUploads()).filter(isUnfinished);
    if (unfinished.filter((upload) => upload.projectId === projectId).length >= MAX_UNFINISHED) {
      throw new ApiError('conflict', `This project already has ${MAX_UNFINISHED} unfinished uploads. Complete or cancel one first.`);
    }
    const { availableBytes } = await readNormalizeDestinationSpace(runtimeProfile().rootDir);
    const promised = unfinished.reduce((sum, upload) => sum + upload.sizeBytes - upload.receivedBytes, 0);
    if (availableBytes - promised - sizeBytes < RESERVED_DISK_BYTES) {
      throw new ApiError('storage_full', 'The server does not have enough free disk space for this file.');
    }
    const now = Date.now();
    const upload: Upload = {
      id: randomUUID(),
      projectId,
      fileName,
      sizeBytes,
      receivedBytes: 0,
      status: 'receiving',
      createdAt: now,
      updatedAt: now,
      createdBy: actorOf(principal),
    };
    await mkdir(folderOf(upload), { recursive: true, mode: 0o700 });
    await writeFile(fileOf(upload), '', { mode: 0o600 });
    await syncDirectory(folderOf(upload));
    await uploads.write(upload);
    return upload;
  });
}

/** Append one chunk at exactly `offset`, all of it or none of it. */
export async function appendUpload(input: {
  readonly projectId: string;
  readonly uploadId: string;
  readonly offset: number;
  readonly body: AsyncIterable<Uint8Array>;
}): Promise<Upload> {
  const { projectId, uploadId, offset } = input;
  // The whole chunk is in memory before anything is written, so a dropped connection
  // leaves no trace and a slow one does not block the upload for a retry.
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of input.body) {
    length += part.length;
    if (length > UPLOAD_CHUNK_BYTES) {
      throw new ApiError('payload_too_large', `Send at most ${UPLOAD_CHUNK_BYTES} bytes at a time.`);
    }
    parts.push(part);
  }
  if (length === 0) throw new ApiError('invalid_request', 'The request has no bytes in its body.');
  return withUpload(projectId, uploadId, async (upload) => {
    const { receivedBytes, sizeBytes } = upload;
    if (offset !== receivedBytes) {
      throw new ApiError('conflict', `The next chunk must start at offset ${receivedBytes}.`, { receivedBytes });
    }
    // Also keeps finished files untouched: they have no room left.
    if (offset + length > sizeBytes) {
      throw new ApiError('invalid_request', `This goes past the ${sizeBytes} bytes announced for this upload.`, { receivedBytes });
    }
    try {
      await truncate(fileOf(upload), offset);
      await appendFile(fileOf(upload), Buffer.concat(parts), { flush: true });
      const appended = { ...upload, receivedBytes: offset + length, updatedAt: Date.now() };
      await uploads.write(appended);
      return appended;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error;
      // No receivedBytes here: the record may have been replaced before the disk refused.
      throw new ApiError('storage_full', 'The server ran out of disk space. Once it has more, ask get_upload where to continue.');
    }
  });
}

export function completeUpload(projectId: string, uploadId: string, sha256: string): Promise<Upload> {
  return withUpload(projectId, uploadId, async (upload) => {
    if (!isUnfinished(upload)) {
      if (upload.sha256 === sha256) return upload;
      throw new ApiError('conflict', 'This upload is already complete with a different checksum.');
    }
    const { receivedBytes, sizeBytes } = upload;
    if (receivedBytes !== sizeBytes) {
      throw new ApiError('conflict', `Only ${receivedBytes} of ${sizeBytes} bytes have arrived. Send the rest first.`, { receivedBytes });
    }
    const updatedAt = Date.now();
    if (await sha256File(fileOf(upload)) !== sha256) {
      await uploads.write({ ...upload, receivedBytes: 0, updatedAt });
      await truncate(fileOf(upload));
      throw new ApiError('checksum_mismatch', 'The bytes that arrived do not match this checksum. Send the file again from offset 0.', { receivedBytes: 0 });
    }
    const ready: Upload = { ...upload, status: 'ready', sha256, updatedAt };
    await uploads.write(ready);
    return ready;
  });
}

/** Offer a paid result of the service as an upload that import_upload can add to the project. Repeating it changes nothing. */
export async function keepUpload({ sourcePath, ...input }: Pick<Upload, 'id' | 'projectId' | 'fileName' | 'createdBy'> & {
  readonly sourcePath: string;
}): Promise<Upload> {
  const existing = await uploads.read(input.projectId, input.id);
  if (existing) return existing;
  const [{ size }, sha256, now] = [await stat(sourcePath), await sha256File(sourcePath), Date.now()];
  const upload: Upload = {
    ...input, sizeBytes: size, receivedBytes: size, sha256, status: 'ready', paid: true, createdAt: now, updatedAt: now,
  };
  await removeLeftover(folderOf(upload)); // Half of an earlier try.
  await mkdir(folderOf(upload), { recursive: true, mode: 0o700 });
  await linkOrCopyFile(sourcePath, fileOf(upload));
  await uploads.write(upload);
  return upload;
}

export function importUpload(input: {
  readonly projectId: string;
  readonly uploadId: string;
  readonly expectedRevision: string;
  readonly principal: Principal;
}): Promise<ImportResult> {
  const { projectId, uploadId, expectedRevision, principal } = input;
  return withUpload(projectId, uploadId, async (upload) => {
    if (isUnfinished(upload)) {
      throw new ApiError('conflict', 'This upload is not complete yet. Send all bytes and call complete_upload first.');
    }
    if (upload.status === 'imported') {
      throw new ApiError('conflict', 'This upload was already imported. list_assets shows its asset.');
    }
    const result = await importFiles({
      projectId,
      expectedRevision,
      paths: [fileOf(upload)],
      principal,
      uploadFolder: folderOf(upload),
    });
    await markImported(upload);
    return result;
  });
}

async function markImported(upload: Upload): Promise<void> {
  try {
    await uploads.write({ ...upload, status: 'imported', updatedAt: Date.now() });
    await removeLeftover(folderOf(upload)); // Or at the next start.
  } catch (error) {
    // The import is done all the same. The upload goes when it expires.
    console.error(`[headless] could not mark upload ${upload.id} as imported:`, error);
  }
}

/** Store a complete upload in the media library. Asked again, because the reply got lost, it gives the same answer. */
export function publishUpload(projectId: string, uploadId: string): Promise<PublishedFile> {
  return withUpload(projectId, uploadId, async (upload) => {
    if (upload.published) return upload.published;
    if (upload.status !== 'ready') {
      throw new ApiError('conflict', upload.status === 'imported'
        ? 'This upload was already imported. list_assets shows its asset.'
        : 'This upload is not complete yet. Send all bytes and call complete_upload first.');
    }
    const published = (await publishFile({ projectId, path: fileOf(upload), root: folderOf(upload), store: true, sha256: upload.sha256 }))!;
    await markImported({ ...upload, published });
    return published;
  });
}

export function cancelUpload(projectId: string, uploadId: string): Promise<void> {
  return withUpload(projectId, uploadId, removeUpload);
}

/** Runs `work` with a folder beside the uploads, for a file that comes another way. A service that is killed removes it at its next start. */
export async function withDownloadFolder<T>(projectId: string, work: (folder: string) => Promise<T>): Promise<T> {
  const folder = join(uploads.directory(projectId), randomUUID());
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    return await work(folder);
  } finally {
    await removeLeftover(folder);
  }
}

/** Remove the folders that nothing needs any more: without a record, or with a file that the library has. */
export async function recoverUploads(): Promise<void> {
  await removeUnrecordedFiles(uploads);
  for (const upload of (await allUploads()).filter(({ status }) => status === 'imported')) {
    await removeLeftover(folderOf(upload));
  }
}
