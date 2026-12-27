// Download the release of yt-dlp in shared/yt-dlp-release.ts, for the server image. The desktop app fetches
// the same one by itself on first use.
//
//   node scripts/sync-yt-dlp.mjs <file>
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { YT_DLP_DOWNLOADS, YT_DLP_VERSION, ytDlpAsset } from '../shared/yt-dlp-release.ts';
import { archiveProblem, fetchArchive } from './sync-whisper-cli.mjs';

/** Puts the program for this computer at `path`, unless it is there. */
export async function installYtDlp(path, download = fetchArchive, asset = ytDlpAsset(process.platform, process.arch)) {
  if (!asset) throw new Error(`there is no yt-dlp for ${process.platform} ${process.arch}`);
  const problem = (bytes) => archiveProblem(bytes, { archiveBytes: asset.bytes, archiveSha256: asset.sha256 });
  const installed = await readFile(path).catch(() => null);
  if (installed && !problem(installed)) return;
  const bytes = await download(`${YT_DLP_DOWNLOADS}/${YT_DLP_VERSION}/${asset.name}`);
  const refused = problem(bytes);
  if (refused) throw new Error(`refusing ${asset.name}: ${refused}`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, bytes);
  await chmod(`${path}.part`, 0o755);
  await rename(`${path}.part`, path);
}

async function main([path]) {
  if (!path) throw new Error('usage: node scripts/sync-yt-dlp.mjs <file>');
  await installYtDlp(path);
  console.log(`[yt-dlp] ${YT_DLP_VERSION} ready at ${path}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[yt-dlp] ${error.message}`);
    process.exitCode = 1;
  });
}
