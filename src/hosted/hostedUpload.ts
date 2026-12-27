// Sends a file to the server in chunks. The server keeps what arrived, so a lost network only delays an
// upload, and after a reload the same file goes on where it stopped.
import type { EditorOperations } from '../../shared/hosted-editor';
import { t } from '../i18n/locale';
import type { UploadedMediaLocation } from '../media/uploadResponse';
import { openProjectId } from './availability';
import { callOperation, HEADLESS_API, hostedHeaders, OperationError } from './headlessClient';
import { hostedPage } from './hostedMode';
import { createPatience, isPassing, within, type Patience } from './patience';
import { sha256Hex } from './sha256';

/** An upload as the server describes it. */
export interface StoredUpload {
  readonly id: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
  readonly status: 'receiving' | 'ready' | 'imported';
  readonly createdBy: { readonly id: string };
  readonly sha256?: string;
}

/** A file that this window is sending. */
export interface ActiveUpload {
  readonly key: string;
  readonly name: string;
  readonly ratio: number;
  /** The network is gone; it goes on by itself. */
  readonly waiting: boolean;
  /** All bytes are there; the server makes the file ready for the editor. */
  readonly finishing: boolean;
  cancel(): void;
}

/** Its message is for the person: translated, or the server's own words. */
export class HostedUploadError extends Error {}

const SMALLEST_CHUNK = 256 * 1024;
const FIRST_CHUNK = 1024 * 1024;
/** What the server takes at once: UPLOAD_CHUNK_BYTES in server/headless/contract.ts. */
const LARGEST_CHUNK = 8 * 1024 * 1024;
const CHUNK_TIMEOUT_MS = 60_000;

let active: readonly ActiveUpload[] = [];
const listeners = new Set<() => void>();

export const activeUploads = (): readonly ActiveUpload[] => active;
export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(next: readonly ActiveUpload[]): void {
  active = next;
  listeners.forEach((listener) => listener());
}

/** Puts something that is on its way into the list that people see. `end` takes it out again. */
export function showTransfer(name: string, cancel: () => void): { update(change: Partial<ActiveUpload>): void; end(): void } {
  const key = crypto.randomUUID();
  publish([...active, { key, name, ratio: 0, waiting: false, finishing: false, cancel }]);
  return {
    update: (change) => publish(active.map((upload) => (upload.key === key ? { ...upload, ...change } : upload))),
    end: () => publish(active.filter((upload) => upload.key !== key)),
  };
}

/** Held while a window sends an upload, so that no other window sends the same one. */
const lockOf = (uploadId: string): string => `occ-upload:${uploadId}`;

function hashInBackground(file: File): Promise<string> {
  if (typeof Worker === 'undefined') return sha256Hex(file);
  const worker = new Worker(new URL('./sha256.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<string>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<{ sha256?: string; error?: string }>) => (
      data.sha256 ? resolve(data.sha256) : reject(new Error(data.error))
    );
    worker.onerror = (event) => reject(new Error(event.message));
    worker.postMessage(file);
  }).finally(() => worker.terminate());
}

async function ownUploads(projectId: string, signal?: AbortSignal): Promise<StoredUpload[]> {
  const mine = `user:${hostedPage()?.user.id}`;
  const { uploads } = await callOperation<{ uploads: StoredUpload[] }>('list_uploads', { projectId, limit: 200 }, within(30_000, signal));
  return uploads.filter(({ createdBy, status }) => createdBy.id === mine && status !== 'imported');
}

/** What an earlier visit began and no window goes on with. */
export async function interruptedUploads(projectId: string, signal?: AbortSignal): Promise<StoredUpload[]> {
  const { held = [] } = await navigator.locks.query();
  const busy = new Set(held.map(({ name }) => name));
  return (await ownUploads(projectId, signal)).filter(({ id }) => !busy.has(lockOf(id)));
}

export async function discardUpload(projectId: string, uploadId: string): Promise<void> {
  await callOperation('cancel_upload', { projectId, uploadId });
}

interface Sending {
  readonly projectId: string;
  readonly file: File;
  readonly hash: Promise<string>;
  readonly signal: AbortSignal;
  readonly patience: Patience;
  update(change: Partial<ActiveUpload>): void;
}

/** The upload that this window now sends, until `release`. */
interface Claim {
  readonly id: string;
  readonly receivedBytes: number;
  release(): void;
}

function tryLock(name: string): Promise<(() => void) | null> {
  return new Promise((resolve, reject) => {
    navigator.locks.request(name, { ifAvailable: true }, (lock) => (
      lock ? new Promise<void>((release) => { resolve(release); }) : resolve(null)
    )).catch(reject);
  });
}

/** Goes on with an earlier upload of this file, or begins one. Safe to repeat: what a lost answer began is found again. */
async function claimUpload({ projectId, file, hash, signal }: Sending): Promise<Claim> {
  const isThisFile = ({ fileName, sizeBytes }: StoredUpload) => fileName === file.name && sizeBytes === file.size;
  for (const { id } of (await ownUploads(projectId, signal)).filter(isThisFile)) {
    const release = await tryLock(lockOf(id));
    if (!release) continue;
    try {
      // Again, now that no other window can finish it.
      const upload = (await ownUploads(projectId, signal)).find((current) => current.id === id);
      if (upload && (upload.status === 'receiving' || upload.sha256 === await hash)) return { ...upload, release };
    } catch (error) {
      release();
      throw error;
    }
    release();
  }
  const { upload } = await callOperation<{ upload: StoredUpload }>(
    'create_upload', { projectId, fileName: file.name, sizeBytes: file.size }, signal,
  );
  return { ...upload, release: await tryLock(lockOf(upload.id)) ?? (() => undefined) };
}

/** Returns how many bytes the server has now. */
async function putChunk({ projectId, signal }: Sending, uploadId: string, offset: number, body: ArrayBuffer): Promise<number> {
  const timed = within(CHUNK_TIMEOUT_MS, signal);
  let response: Response;
  let reply: { result?: { upload: StoredUpload }; error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
  try {
    response = await fetch(`${HEADLESS_API}/uploads/${projectId}/${uploadId}?offset=${offset}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', ...hostedHeaders() },
      body,
      signal: timed,
    });
    reply = await response.json().catch(() => null);
  } catch (error) {
    timed.throwIfAborted();
    throw new OperationError('offline', String(error));
  }
  if (reply?.result) return reply.result.upload.receivedBytes;
  const { code, message, details } = reply?.error ?? {
    // A proxy in between may take less at once than the server.
    code: response.status === 413 ? 'payload_too_large' : 'offline', message: `The server answered ${response.status}.`,
  };
  throw new OperationError(code, message, details);
}

/** Sends the bytes from `offset` on, in chunks that take a second or two on this connection. */
async function sendBytes(sending: Sending, uploadId: string, offset: number): Promise<void> {
  const { projectId, file, signal, patience, update } = sending;
  let size = FIRST_CHUNK;
  let largest = LARGEST_CHUNK;
  while (offset < file.size) {
    update({ ratio: offset / file.size });
    // Read first: a file that was moved or deleted must not look like a lost network.
    const body = await file.slice(offset, offset + size).arrayBuffer();
    const startedAt = performance.now();
    try {
      offset = await putChunk(sending, uploadId, offset, body);
      const seconds = (performance.now() - startedAt) / 1000;
      if (seconds < 1) size = Math.min(largest, size * 2);
      else if (seconds > 4) size = Math.max(SMALLEST_CHUNK, size / 2);
    } catch (error) {
      signal.throwIfAborted();
      const { code, details } = error instanceof OperationError ? error : { code: '', details: undefined };
      if (code === 'conflict' && typeof details?.receivedBytes === 'number') {
        // The answer to an earlier try of this chunk got lost, or another machine sends the same file.
        offset = details.receivedBytes;
        continue;
      }
      if (code === 'payload_too_large' && size > SMALLEST_CHUNK) {
        size = largest = size / 2;
        continue;
      }
      if (!isPassing(error)) throw error;
      size = Math.max(SMALLEST_CHUNK, size / 2);
      await patience.pause();
      const { upload } = await patience.until(() => (
        callOperation<{ upload: StoredUpload }>('get_upload', { projectId, uploadId }, within(30_000, signal))
      ));
      offset = upload.receivedBytes;
    }
  }
}

async function send(sending: Sending, { id: uploadId, receivedBytes }: Claim): Promise<UploadedMediaLocation> {
  const { projectId, hash, signal, patience, update } = sending;
  const sendFrom = async (offset: number) => {
    await sendBytes(sending, uploadId, offset);
    update({ ratio: 1, finishing: true });
    const sha256 = await hash;
    await patience.until(() => callOperation('complete_upload', { projectId, uploadId, sha256 }, signal));
  };
  await sendFrom(receivedBytes).catch((error: unknown) => {
    if (!(error instanceof OperationError) || error.code !== 'checksum_mismatch') throw error;
    // Another file with this name and size had begun the upload. The server starts it over.
    update({ finishing: false });
    return sendFrom(0);
  });
  const { src, metadata } = await patience.until(() => (
    callOperation<EditorOperations['publish_upload'][1]>('publish_upload', { projectId, uploadId }, signal)
  ));
  const number = (name: string) => (typeof metadata[name] === 'number' ? { [name]: metadata[name] } : {});
  // Of the file as it was sent: the server may have converted what it stored.
  return { src, sourceContentHash: await hash, ready: { ...number('width'), ...number('height'), ...number('durationSeconds') } };
}

function explained(error: unknown): unknown {
  if (!(error instanceof OperationError)) return error;
  if (error.code === 'unauthenticated') {
    return new HostedUploadError(t('登录已失效。请重新登录，再次选择同一文件即可从中断处继续。'));
  }
  if (error.code === 'forbidden') return new HostedUploadError(t('你没有向此项目上传素材的权限。'));
  if (error.code === 'storage_full') return new HostedUploadError(t('服务器磁盘空间不足，无法存放此文件。'));
  if (error.code === 'import_failed') return new HostedUploadError(t('服务器无法读取此文件。它可能已损坏、编码格式不受支持，或服务器磁盘空间不足。'));
  if (error.code === 'unsupported_media_type') return new HostedUploadError(t('服务器不支持此文件类型。请选择常见的视频、音频或图片文件。'));
  return new HostedUploadError(error.message);
}

/**
 * Sends a file into the media library of the open project, or of `projectId`, which need not be open. The
 * document does not change: that is the editor's part. Leaving the open project pauses it; choosing the same
 * file there goes on.
 */
export async function uploadHostedFile(
  file: File,
  onProgress?: (ratio: number) => void,
  options: { readonly projectId?: string; readonly retryAfterMs?: number } = {},
): Promise<UploadedMediaLocation> {
  const projectId = options.projectId ?? openProjectId();
  const controller = new AbortController();
  const { signal } = controller;
  let claim: Claim | undefined;
  let cancelled = false;
  const shown = showTransfer(file.name, () => {
    cancelled = true;
    controller.abort(new HostedUploadError(t('上传已取消')));
  });
  const update = (change: Partial<ActiveUpload>) => {
    if (change.ratio !== undefined) onProgress?.(change.ratio);
    shown.update(change);
  };
  const leave = () => {
    if (options.projectId || location.hash.includes(projectId)) return;
    controller.abort(new HostedUploadError(t('已离开项目，上传已暂停。返回项目后再次选择同一文件即可继续。')));
  };
  globalThis.addEventListener?.('hashchange', leave);
  const patience = createPatience(signal, (waiting) => update({ waiting }), options.retryAfterMs);
  const hash = hashInBackground(file);
  hash.catch(() => undefined); // Reported where it is awaited, unless sending fails first.
  const sending = { projectId, file, hash, signal, patience, update };
  try {
    claim = await patience.until(() => claimUpload(sending));
    return await send(sending, claim);
  } catch (error) {
    // A file that the server cannot read stays unreadable: to choose it again would not help.
    const isUnreadable = error instanceof OperationError && error.code === 'import_failed';
    if ((cancelled || isUnreadable) && claim) await discardUpload(projectId, claim.id).catch(() => undefined);
    throw explained(error);
  } finally {
    claim?.release();
    globalThis.removeEventListener?.('hashchange', leave);
    shown.end();
  }
}
