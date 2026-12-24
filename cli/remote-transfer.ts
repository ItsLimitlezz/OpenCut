// Work with a remote service that takes more than one request: sending a file,
// fetching an artifact, following a job. Every request repeated here is safe to
// repeat, so a lost connection only costs time.
import { constants, statSync } from 'node:fs';
import { open, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { UPLOAD_CHUNK_BYTES, type JsonObject, type ResultImage } from '../server/headless/contract.ts';
import { sha256File } from '../shared/node-content-hash.ts';
import { CliError, EXIT_FAILURE, EXIT_JOB_FAILED, EXIT_UNREACHABLE, EXIT_USAGE, failure } from './errors.ts';
import type { RemoteClient } from './remote-client.ts';

/**
 * Reports progress; the command decides how to print it. The events are:
 *   { uploadId | artifactId, receivedBytes, sizeBytes }
 *   { jobId, status, progress, phase?, processedFrames?, totalFrames? }
 *   { retryInSeconds, code }   the connection failed and will be tried again
 */
export type OnProgress = (event: JsonObject) => void;

const RETRIES = 5;
const PROGRESS_INTERVAL_MS = 1000;
/** A download that receives nothing for this long is treated as broken. */
const STALL_MS = 60_000;
/** Short, because each answer is also the progress a person sees. */
const JOB_WAIT_SECONDS = 2;
const JOB_ANSWER_LIMIT_MS = 30_000;

interface Upload {
  readonly id: string;
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly receivedBytes: number;
}

interface Artifact {
  readonly name: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

interface Job {
  readonly status: string;
  readonly progress: number;
  readonly phase?: string;
  readonly processedFrames?: number;
  readonly totalFrames?: number;
  readonly error?: { readonly code: string; readonly message: string };
}

function codeOf(error: unknown): unknown {
  return error instanceof CliError ? error.report.code : undefined;
}

/**
 * Tries again after a lost connection, up to five times with a growing pause.
 * `first` marks the first request to the service: when its first try finds nobody,
 * or something else, the address is wrong and waiting does not help.
 */
async function persist<T>(
  onProgress: OnProgress,
  request: (again: boolean) => Promise<T>,
  first = false,
): Promise<T> {
  for (let failures = 0; ; failures += 1) {
    try {
      return await request(failures > 0);
    } catch (error) {
      const code = codeOf(error);
      const lost = error instanceof CliError && error.exitCode === EXIT_UNREACHABLE
        && !(first && failures === 0 && (code === 'unreachable' || code === 'invalid_response'));
      if (!lost || failures === RETRIES) throw error;
      const retryInSeconds = 2 ** failures;
      onProgress({ retryInSeconds, code });
      await new Promise((done) => { setTimeout(done, retryInSeconds * 1000); });
    }
  }
}

/** Says in one line what is wrong with a local file. Other errors stay as they are. */
async function withLocalFile<T>(path: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const { syscall, message } = error as NodeJS.ErrnoException;
    if (syscall === undefined) throw error;
    throw failure(EXIT_FAILURE, 'local_file', `Cannot use ${path} (${message}).`);
  }
}

function byteProgress(onProgress: OnProgress, id: JsonObject, sizeBytes: number): (receivedBytes: number) => void {
  let reportedAt = -Infinity;
  return (receivedBytes) => {
    const now = performance.now();
    if (now - reportedAt < PROGRESS_INTERVAL_MS && receivedBytes < sizeBytes) return;
    reportedAt = now;
    onProgress({ ...id, receivedBytes, sizeBytes });
  };
}

/** Send a local file in chunks and check it arrived intact. Resolves with the finished upload. */
export function uploadFile(client: RemoteClient, { projectId, file, name = basename(file), resume, onProgress }: {
  readonly projectId: string;
  readonly file: string;
  readonly name?: string;
  /** Continue this upload instead of starting another. */
  readonly resume?: string;
  readonly onProgress: OnProgress;
}): Promise<JsonObject> {
  return withLocalFile(file, async () => {
    const original = await stat(file);
    const sizeBytes = original.size;
    if (!original.isFile() || sizeBytes === 0) {
      throw failure(EXIT_USAGE, 'invalid_request', `${file} is empty or not a file.`);
    }
    async function requireUnchanged(): Promise<void> {
      const { size, mtimeMs } = await stat(file);
      if (size === sizeBytes && mtimeMs === original.mtimeMs) return;
      throw failure(EXIT_FAILURE, 'file_changed', `${file} changed while it was being sent. Upload it again once nothing writes to it.`);
    }
    async function readUpload(uploadId: string): Promise<Upload> {
      return (await client.call('get_upload', { projectId, uploadId })).upload as Upload;
    }

    // Before create_upload: a file that cannot be read must not leave an upload behind.
    const handle = await open(file);
    try {
      let upload: Upload;
      let chunkBytes = UPLOAD_CHUNK_BYTES;
      if (resume === undefined) {
        const created = await client.call('create_upload', { projectId, fileName: name, sizeBytes });
        upload = created.upload as Upload;
        chunkBytes = created.chunkBytes as number;
      } else {
        upload = await persist(onProgress, () => readUpload(resume), true);
        if (upload.fileName !== name || upload.sizeBytes !== sizeBytes) {
          throw failure(
            EXIT_USAGE,
            'invalid_request',
            `Upload ${resume} is for ${upload.fileName} with ${upload.sizeBytes} bytes, not for ${name} with ${sizeBytes} bytes. Continue with that file and name, or start a new upload without --resume.`,
          );
        }
      }

      const { id: uploadId } = upload;
      let { receivedBytes } = upload;
      const report = byteProgress(onProgress, { uploadId }, sizeBytes);
      report(receivedBytes);
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, sizeBytes));
      while (receivedBytes < sizeBytes) {
        const offset = receivedBytes;
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, sizeBytes - offset), offset);
        await requireUnchanged();
        receivedBytes = await persist(onProgress, async (again) => {
          if (again) {
            const current = await readUpload(uploadId);
            if (current.receivedBytes !== offset) return current.receivedBytes;
          }
          try {
            await client.putChunk(projectId, uploadId, offset, buffer.subarray(0, bytesRead));
            return offset + bytesRead;
          } catch (error) {
            if (codeOf(error) !== 'conflict') throw error;
            // The bytes for this place are there already: from a try whose connection broke, from a
            // run that this one continues, or sent twice on the way. The checksum tells if they are right.
            const current = await readUpload(uploadId);
            if (current.receivedBytes === offset) throw error;
            return current.receivedBytes;
          }
        });
        report(receivedBytes);
      }

      const sha256 = await sha256File(file);
      await requireUnchanged();
      const completed = await persist(onProgress, () => client.call('complete_upload', { projectId, uploadId, sha256 }));
      return completed.upload as JsonObject;
    } finally {
      await handle.close();
    }
  });
}

/** The name comes from another machine, so it must not choose a folder or hide the file. */
function plainFileName(name: string, fallback: string): string {
  const last = name.split(/[/\\]/).at(-1) ?? '';
  return last.replace(/[\p{Cc}\p{Bidi_Control}<>:"|?*]/gu, '_').replace(/^[.\s]+/, '') || fallback;
}

function requireFree(target: string, force: boolean): void {
  const existing = statSync(target, { throwIfNoEntry: false });
  if (!existing || (force && existing.isFile())) return;
  throw failure(
    EXIT_FAILURE,
    'target_exists',
    existing.isFile()
      ? `${target} already exists. Choose another name, or replace it with --force.`
      : `${target} already exists and is not a file. Choose another name.`,
  );
}

/** Writes all bytes at `position`, wherever the file ends. */
async function writeAt(handle: FileHandle, bytes: Buffer, position: number): Promise<void> {
  for (let written = 0; written < bytes.length;) {
    written += (await handle.write(bytes, written, bytes.length - written, position + written)).bytesWritten;
  }
}

/** Save an artifact to `out` (a file or an existing directory). Resolves with where it is. */
export function downloadArtifact(client: RemoteClient, { projectId, artifactId, out, force, onProgress }: {
  readonly projectId: string;
  readonly artifactId: string;
  readonly out: string;
  readonly force: boolean;
  readonly onProgress: OnProgress;
}): Promise<JsonObject> {
  return withLocalFile(out, async () => {
    const answer = await persist(onProgress, () => client.call('get_artifact', { projectId, artifactId }), true);
    const { name, sizeBytes, sha256 } = answer.artifact as Artifact;
    const target = statSync(out, { throwIfNoEntry: false })?.isDirectory()
      ? join(out, plainFileName(name, artifactId))
      : out;
    requireFree(target, force);

    // Named after the artifact: another file must neither be continued nor lost. Two runs of the
    // same command share it. They put the same bytes in the same places, so neither harms the other.
    const part = `${target}.${artifactId.slice(0, 8)}.part`;
    const handle = await open(part, constants.O_RDWR | constants.O_CREAT);
    const isInPlace = async (): Promise<boolean> => {
      const [mine, there] = [await handle.stat(), statSync(target, { throwIfNoEntry: false })];
      return there?.ino === mine.ino && there.dev === mine.dev;
    };
    try {
      let receivedBytes = (await handle.stat()).size;
      const report = byteProgress(onProgress, { artifactId }, sizeBytes);
      report(receivedBytes);

      /** Adds what one response brings. Only a response without a single byte counts as a failure. */
      const receive = async (): Promise<void> => {
        const start = receivedBytes;
        const res = await client.getArtifact(projectId, artifactId, start);
        res.setTimeout(STALL_MS, () => res.destroy(new Error('stalled')));
        try {
          for await (const chunk of res as AsyncIterable<Buffer>) {
            await writeAt(handle, chunk, receivedBytes);
            receivedBytes += chunk.length;
            report(receivedBytes);
            if (receivedBytes > sizeBytes) break;
          }
        } catch (error) {
          if (error !== res.errored) throw error;
        }
        if (receivedBytes === start) {
          throw failure(EXIT_UNREACHABLE, 'connection_lost', 'The connection broke during the download. Run the same command again to continue it.');
        }
      };

      // What an earlier run left may belong to another artifact, so it gets a second chance from zero.
      for (let fresh = receivedBytes === 0; ; fresh = true) {
        while (receivedBytes < sizeBytes) await persist(onProgress, receive);
        await handle.sync();
        if (await sha256File(part, () => handle.createReadStream({ start: 0, autoClose: false })) === sha256) break;
        if (fresh) {
          await rm(part, { force: true });
          throw failure(EXIT_FAILURE, 'checksum_mismatch', 'The downloaded bytes do not match the checksum of the artifact, so they were deleted. Download it again.');
        }
        await handle.truncate(sizeBytes);
        receivedBytes = 0;
      }
      // Unless the other run was faster: then the file has its name already.
      if (!await isInPlace()) {
        try {
          requireFree(target, force);
          await rename(part, target);
        } catch (error) {
          // It can also be faster between two of these lines.
          if (!await isInPlace()) {
            // Another run can also have started and finished within this one, with a part of its own.
            if (force || !statSync(target, { throwIfNoEntry: false })?.isFile() || await sha256File(target) !== sha256) throw error;
            await rm(part, { force: true });
          }
        }
      }
    } finally {
      await handle.close();
    }
    return { artifactId, path: resolve(target), sizeBytes, sha256 };
  });
}

/** Run render_frames and save its images in the folder `out`. Resolves with the answer, with a path in place of each image. */
export function saveFrames(client: RemoteClient, { args, out, force }: {
  readonly args: JsonObject;
  readonly out: string;
  readonly force: boolean;
}): Promise<JsonObject> {
  return withLocalFile(out, async () => {
    if (!statSync(out, { throwIfNoEntry: false })?.isDirectory()) {
      throw failure(EXIT_USAGE, 'invalid_request', `--out must be a folder that exists, for the images. ${out} is none.`);
    }
    const { images, ...answer } = await client.call('render_frames', args);
    const files = (images as ResultImage[]).map(({ data, ...image }) => (
      // Number(): the answer comes from another machine and must not choose the place.
      { image: { ...image, path: resolve(out, `frame-${String(Number(image.frame)).padStart(6, '0')}.jpg`) }, data }
    ));
    for (const { image } of files) requireFree(image.path, force);
    // All of them or none: a disk that fills up must not leave half an image or half a set.
    const parts = files.map(({ image }) => `${image.path}.part`);
    try {
      for (const [index, { data }] of files.entries()) await writeFile(parts[index]!, data, 'base64');
      for (const [index, { image }] of files.entries()) await rename(parts[index]!, image.path);
    } finally {
      await Promise.all(parts.map((part) => rm(part, { force: true }).catch(() => undefined)));
    }
    return { ...answer, images: files.map(({ image }) => image) };
  });
}

/** Follow a job to its end. Resolves with the finished job, or throws EXIT_JOB_FAILED. */
export async function waitForJob(client: RemoteClient, { projectId, jobId, onProgress }: {
  readonly projectId: string;
  readonly jobId: string;
  readonly onProgress: OnProgress;
}): Promise<JsonObject> {
  let reported = '';
  for (let first = true; ; first = false) {
    const answer = await persist(onProgress, () => client.call(
      'get_job',
      { projectId, jobId, waitSeconds: JOB_WAIT_SECONDS },
      { timeoutMs: JOB_WAIT_SECONDS * 1000 + JOB_ANSWER_LIMIT_MS },
    ), first);
    const { status, progress, phase, processedFrames, totalFrames, error } = answer.job as unknown as Job;
    if (status === 'completed') return answer.job as JsonObject;
    if (status !== 'queued' && status !== 'running') {
      throw failure(
        EXIT_JOB_FAILED,
        error?.code ?? 'job_cancelled',
        error ? `Job ${jobId} failed: ${error.message}` : `Job ${jobId} was cancelled.`,
        { job: answer.job },
      );
    }
    const event = { jobId, status, progress, phase, processedFrames, totalFrames };
    if (JSON.stringify(event) === reported) continue;
    reported = JSON.stringify(event);
    onProgress(event);
  }
}
