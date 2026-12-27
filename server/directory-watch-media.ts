// Local-media import/normalization glue for the directory importer, split
// out of directory-watch-import.ts to respect the 500-line source ceiling.
import { execFile } from 'node:child_process';
import { basename, extname, join } from 'node:path';
import { promisify } from 'node:util';
import { ffprobeBin, mediaToolEnv } from './media-binaries.ts';
import { uploadDir } from './media-dir.ts';
import { importLocalMedia, type LocalMediaImport } from './local-media-import.ts';
import { normalizeMediaFile, type NormalizeMediaFileResult } from './media-normalization-runner.ts';

/** What ffmpeg may take a media file for. Its other formats include playlists (DASH,
 *  HLS, concat): named like a video, one would bring in any file or address it lists. */
const MEDIA_FORMATS = [
  'mov', 'matroska', 'mpegts', 'mpeg', 'mpegvideo', 'h264', 'hevc', 'm4v', 'avi', 'flv', 'asf', 'mxf', 'dv',
  'rm', 'nut', 'ivf', 'yuv4mpegpipe', 'mp3', 'wav', 'w64', 'aiff', 'caf', 'au', 'voc', 'aac', 'loas', 'ac3', 'eac3',
  'dts', 'amr', 'flac', 'wv', 'tta', 'ogg',
  'gif', 'apng', 'mjpeg', 'image2', 'jpeg_pipe', 'png_pipe', 'webp_pipe', 'bmp_pipe', 'tiff_pipe',
].join(',');

/** Refuse a file that ffmpeg would not read as one of these formats. Not for SVG. */
export async function assertDirectoryMediaFormat(path: string, signal?: AbortSignal): Promise<void> {
  await promisify(execFile)(
    ffprobeBin(), ['-v', 'error', '-format_whitelist', MEDIA_FORMATS, path],
    { timeout: 30_000, windowsHide: true, signal, env: mediaToolEnv(ffprobeBin()) },
  ).catch((error: Error & { stderr?: string }) => {
    throw new Error(`not a readable media file: ${(error.stderr || error.message).replace(MEDIA_FORMATS, '…').trim()}`);
  });
}

export function importDirectoryLocalMedia(sourcePath: string, name: string): Promise<LocalMediaImport> {
  return importLocalMedia(sourcePath, name);
}
export function normalizeDirectoryVideo(
  inputPath: string,
  publicSrc: string,
  signal: AbortSignal,
): Promise<NormalizeMediaFileResult> {
  const sourceName = basename(publicSrc);
  const outputPath = join(
    uploadDir(), `${basename(sourceName, extname(sourceName))}.normalized.mp4`,
  );
  return normalizeMediaFile({
    inputPath,
    publicSrc,
    outputPath,
    preserveInput: true,
    signal,
    publishR2: false,
    uploadsDirectory: uploadDir(),
  });
}


