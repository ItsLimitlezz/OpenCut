// The part of an import from a link that runs in the worker: it downloads into the folder of the attempt.
import { rename } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { linkFilename, type LinkProgress } from '../../../shared/link-import.ts';
import { sha256File } from '../../../shared/node-content-hash.ts';
import { extensionOf, filenameOf, LinkRefusal, openMedia, saveMedia } from '../../link-import/media-link.ts';
import { downloadPage, lookAtPage } from '../../link-import/page.ts';
import { withWorkFolder } from '../../link-import/run.ts';
import type { JobTask } from '../job-kinds.ts';
import type { ImportLinkInput, ImportLinkResult } from './import-link.ts';

/** The words of get_job. Most of the time goes into the download. */
const PHASES: Readonly<Record<LinkProgress['phase'], string>> = {
  tool: 'fetching_yt_dlp', look: 'reading_page', download: 'downloading', finish: 'finishing',
};

export const importLinkTask: JobTask<ImportLinkInput, ImportLinkResult> = async ({ url, quality, maxBytes }, { folder, update }) => {
  const { signal } = new AbortController(); // The service stops the process instead, and with it everything it started.
  const onProgress = ({ phase, ratio }: LinkProgress) => update({
    phase: PHASES[phase], ...(phase === 'download' && ratio !== undefined ? { progress: Math.min(0.95, ratio * 0.95) } : {}),
  });
  const response = await openMedia(url, signal, maxBytes).catch((error: unknown) => {
    throw error instanceof LinkRefusal && !error.code ? Object.assign(new Error(error.message), { code: 'invalid_link' }) : error;
  });
  if (response) {
    const filename = filenameOf(url, 'media');
    const extension = extensionOf(url, response.headers.get('content-type'));
    const file = `media${extension}`;
    const { contentHash } = await saveMedia(response, join(folder, file), maxBytes, onProgress);
    return { file, sha256: contentHash, name: filename, filename };
  }
  return withWorkFolder(folder, async (workDir) => {
    const run = { workDir, signal, maxBytes, onProgress };
    const page = await lookAtPage(url, run);
    const finished = await downloadPage(page, quality, run);
    const extension = extname(finished);
    const file = `media${extension}`;
    await rename(finished, join(folder, file));
    return {
      file, sha256: await sha256File(join(folder, file)), name: page.title, filename: linkFilename(page.title, extension), sourcePage: page.sourcePage,
    };
  });
};
