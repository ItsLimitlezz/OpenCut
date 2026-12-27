// Keeps a second copy of the media in the R2 bucket that an administrator has set up. It looks at the folder instead
// of at each way in: uploads, imports, what an agent generated and what was converted later all end up there. What
// did not get through, because the bucket did not answer or the server stopped, is simply still missing next time. Who needs a file that
// this server has lost gets it back from there: resolveOrHydrateUploadFile().
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isSafeUploadName, mimeFor, uploadDir } from '../media-dir.ts';
import { atomicWriteFile } from '../plugins/project-store-durable.ts';
import { putUploadFile, r2Config } from '../r2.ts';
import { runtimeProfile } from '../runtime-profile.ts';

const EVERY_MS = 60_000;
/** A younger file may still be written. */
const SETTLED_MS = 15_000;
/** The most that R2 takes in one piece. */
const MAX_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

/** What the bucket has, by name, with the size and time that each file had then. */
interface Copied {
  readonly bucket: string;
  readonly files: Record<string, string>;
}

const statePath = () => join(runtimeProfile().rootDir, 'headless', 'cloud-media.json');

async function readCopied(bucket: string): Promise<Copied> {
  try {
    const known = JSON.parse(await readFile(statePath(), 'utf8')) as Copied;
    if (known.bucket === bucket && typeof known.files === 'object') return known;
  } catch {
    // Nothing yet, or damaged: then everything is copied again.
  }
  return { bucket, files: {} };
}

/** Says a problem once, not every minute. */
let problem = '';
function report(text: string, error?: unknown): void {
  if (text && text !== problem) console.error(`[web] ${text}`, error ?? '');
  problem = text;
}

/** Copies what the bucket does not have yet, one file after the other. Does nothing without a bucket. */
export async function copyMediaToCloud(now = Date.now()): Promise<void> {
  const config = r2Config();
  if (!config) return;
  const copied = await readCopied(`${config.accountId}/${config.bucket}`);
  const tooLarge: string[] = [];
  for (const name of (await readdir(uploadDir()).catch(() => [])).filter(isSafeUploadName)) {
    const path = join(uploadDir(), name);
    const look = () => stat(path).catch(() => undefined);
    const info = await look();
    const version = `${info?.size}-${Math.round(info?.mtimeMs ?? 0)}`;
    if (!info?.isFile() || !info.size || copied.files[name] === version || now - info.mtimeMs < SETTLED_MS) continue;
    if (info.size > MAX_BYTES) {
      tooLarge.push(name);
      continue;
    }
    try {
      await putUploadFile(name, path, mimeFor(name));
    } catch (error) {
      if (!await look()) continue; // Deleted meanwhile.
      return report('could not copy media to the R2 bucket. This is tried again every minute:', error);
    }
    const after = await look();
    if (`${after?.size}-${Math.round(after?.mtimeMs ?? 0)}` !== version) continue;
    copied.files[name] = version;
    await mkdir(dirname(statePath()), { recursive: true, mode: 0o700 });
    await atomicWriteFile(statePath(), JSON.stringify(copied));
  }
  report(tooLarge.length ? `these files are only on this server, because R2 takes at most 5 GB at once: ${tooLarge.join(', ')}` : '');
}

/** Until the returned function is called. */
export function keepMediaInCloud(): () => void {
  let isCopying = false;
  const timer = setInterval(() => {
    if (isCopying) return;
    isCopying = true;
    void copyMediaToCloud().catch((error: unknown) => report('could not look for media to copy:', error)).finally(() => { isCopying = false; });
  }, EVERY_MS).unref();
  return () => clearInterval(timer);
}
