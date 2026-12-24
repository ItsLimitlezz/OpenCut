// Oversized still-image previews for the directory importer, split out of
// directory-watch-import.ts to respect the 500-line source ceiling.
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { DirectoryImportCancelledError } from './directory-watch-import.ts';

/**
 * Long-side cap for imported still images. Phone photos (24–50 MP) are decoded
 * in full by the preview player and the still renderer; a few of them on one
 * timeline exhausted renderer memory, timed out frame renders and crashed the
 * editor. 4096 px still covers 4K output with headroom. The original file is
 * kept on disk under its stored name.
 */
export const IMPORT_IMAGE_MAX_LONG_SIDE = 4096;

export function imagePreviewName(storedName: string, hasAlpha: boolean): string {
  return `${basename(storedName, extname(storedName))}.preview.${hasAlpha ? 'png' : 'jpg'}`;
}

/** The slice of sharp's API used for previews; sharp's own typings do not
 *  resolve under this project's module settings. */
interface SharpPipeline {
  metadata(): Promise<{ format?: string; width?: number; height?: number; hasAlpha?: boolean }>;
  rotate(): SharpPipeline;
  resize(options: {
    width: number;
    height: number;
    fit: 'inside';
    kernel: 'lanczos3';
    withoutEnlargement: boolean;
  }): SharpPipeline;
  png(): SharpPipeline;
  jpeg(options: { quality: number; mozjpeg: boolean }): SharpPipeline;
  toFile(path: string): Promise<unknown>;
}
type SharpFactory = (input: string, options: { failOn: 'none' }) => SharpPipeline;

function loadSharp(): SharpFactory {
  return createRequire(import.meta.url)('sharp') as SharpFactory;
}

/** Writes the preview beside `storedPath`, the image's place in the upload directory. The
 *  source may be the person's own file, in a folder where no media URL reaches. */
export async function downscaleDirectoryImage(
  sourcePath: string,
  storedPath: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (signal.aborted) throw new DirectoryImportCancelledError();
  const sharp = loadSharp();
  const metadata = await sharp(sourcePath, { failOn: 'none' }).metadata();
  // An SVG named like a photo: drawing it would also draw other images it refers to.
  if (metadata.format === 'svg') return null;
  const longSide = Math.max(metadata.width ?? 0, metadata.height ?? 0);
  if (!longSide || longSide <= IMPORT_IMAGE_MAX_LONG_SIDE) return null;
  const hasAlpha = metadata.hasAlpha === true;
  const outputPath = join(dirname(storedPath), imagePreviewName(basename(storedPath), hasAlpha));
  const pipeline = sharp(sourcePath, { failOn: 'none' })
    .rotate()
    .resize({
      width: IMPORT_IMAGE_MAX_LONG_SIDE,
      height: IMPORT_IMAGE_MAX_LONG_SIDE,
      fit: 'inside',
      kernel: 'lanczos3',
      withoutEnlargement: true,
    });
  try {
    await (hasAlpha ? pipeline.png() : pipeline.jpeg({ quality: 90, mozjpeg: true })).toFile(outputPath);
  } catch (error) {
    await rm(outputPath, { force: true }); // A full disk leaves half of it.
    throw error;
  }
  if (signal.aborted) throw new DirectoryImportCancelledError();
  return outputPath;
}

