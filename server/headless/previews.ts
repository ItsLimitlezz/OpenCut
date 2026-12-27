// Light copies of videos, for a preview over the internet. Making one takes minutes to hours, so it goes
// on without the person who asked for it, one at a time. After a restart whoever opens the project asks again.
import { existsSync } from 'node:fs';
import { stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unreachableFolder } from '../approved-folders.ts';
import { DerivativeQueue, derivativeQueue, type DerivativeLease } from '../derivative-queue.ts';
import { directoryMediaKind } from '../directory-watch-import.ts';
import { resolveOrHydrateUploadFile, resolveUploadFile, uploadDir, uploadReadDirs } from '../media-dir.ts';
import { readNormalizeDestinationSpace } from '../media-normalization-space.ts';
import { recordedMediaReferenceSource } from '../media-references.ts';
import { acquireDerivative, atomicPreviewBuild, previewCachePath, setPreviewCacheSize } from '../plugins/media-preview.ts';
import {
  buildPreviewProxy, knownProbe, previewProxyReason, previousFailure, type PreviewHit, type PreviewSourceProbe, type ProxyEncoding,
} from '../preview-proxy.ts';
import { entriesOf, removeLeftover } from './records.ts';

export type LightProfile = '720p' | '1080p';

export type LightCopy =
  | { readonly status: 'not-needed' | 'ready' | 'preparing'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string; readonly error: string };

/** The limits turn with the picture, or a vertical video would come out much smaller than a horizontal one. */
const scaleTo = (long: number, short: number) => (
  `'min(iw,if(gt(iw,ih),${long},${short}))':'min(ih,if(gt(iw,ih),${short},${long}))'`);
/** Nobody waits, and a film on a small server takes hours. */
const timeoutMs = 6 * 60 * 60_000;

/** bitrate: up to this many bits per second a file is played as it is. A copy has at most three quarters of it. */
const PROFILES: Readonly<Record<LightProfile, ProxyEncoding & { readonly bitrate: number }>> = {
  '720p': { scale: scaleTo(1280, 720), quality: ['-crf', '26', '-maxrate', '3M', '-bufsize', '6M'], timeoutMs, bitrate: 4_000_000 },
  '1080p': { scale: scaleTo(1920, 1080), quality: ['-crf', '23', '-maxrate', '7500k', '-bufsize', '15M'], timeoutMs, bitrate: 10_000_000 },
};

/** The desktop app keeps half a gigabyte of previews, which one film would fill here. */
const CACHE_BYTES = 20 * 1024 ** 3;
const RESERVED_DISK_BYTES = 1024 ** 3;
/** A killed service leaves an unfinished copy. One that is being written is never this old. */
const STALE_MS = 60 * 60_000;
const ANSWER_WITHIN_MS = 5000;
const NO_SPACE = 'The server does not have enough free disk space for a light copy of this video.';

const queue = new DerivativeQueue(1);
const making = new Map<string, DerivativeLease<void>>();

const pathOf = ({ name, source }: PreviewHit, profile: LightProfile, kind = 'proxy', extension = 'mp4') => (
  previewCachePath(name, source, `${profile}.${kind}`, extension));

async function mediaFile(name: string): Promise<PreviewHit | null> {
  // A whole project of files on a NAS that is off is asked for at once.
  const sources = uploadReadDirs().map((directory) => recordedMediaReferenceSource(directory, name));
  if ((await Promise.all(sources.map((source) => source && unreachableFolder(source)))).some(Boolean)) return null;
  const file = resolveUploadFile(name) ?? (await resolveOrHydrateUploadFile(name))?.file;
  const info = file && await stat(file).catch(() => null);
  return info ? { name, file, source: { size: info.size, mtimeMs: info.mtimeMs } } : null;
}

async function readProbe(hit: PreviewHit): Promise<PreviewSourceProbe> {
  const lease = derivativeQueue.acquire(`${pathOf(hit, '720p')}#probe`, (signal) => knownProbe(hit, signal));
  return lease.promise.finally(lease.release);
}

function reasonFor(probe: PreviewSourceProbe, bytes: number, profile: LightProfile): string | null {
  if (!probe.codec || probe.alpha) return null;
  const tooHeavy = probe.durationMs > 0 && (bytes * 8000) / probe.durationMs > PROFILES[profile].bitrate;
  return previewProxyReason(probe, false) ?? (tooHeavy ? 'high-bitrate' : null);
}

async function hasSpaceFor(durationMs: number, profile: LightProfile): Promise<boolean> {
  const { availableBytes } = await readNormalizeDestinationSpace(uploadDir());
  return availableBytes - (durationMs / 8000) * PROFILES[profile].bitrate > RESERVED_DISK_BYTES;
}

function make(hit: PreviewHit, profile: LightProfile, reason: string, durationMs: number): void {
  const path = pathOf(hit, profile);
  if (making.has(path)) return;
  const lease = acquireDerivative(queue, path, async (signal) => {
    const failure = pathOf(hit, profile, 'proxy-status', 'json');
    try {
      await atomicPreviewBuild(path, (tmp) => buildPreviewProxy(hit.file, tmp, signal, PROFILES[profile]));
      await unlink(failure).catch(() => undefined);
    } catch (error) {
      // What failed for lack of space may work later.
      if (signal.aborted || !await hasSpaceFor(durationMs, profile)) throw error;
      // Remembered, or every window would start it again.
      await atomicPreviewBuild(failure, (tmp) => (
        writeFile(tmp, JSON.stringify({ reason, error: 'The server could not make a light copy of this video. Its log has the details.' }))
      ));
      throw error;
    }
  });
  making.set(path, lease);
  lease.promise
    .catch((error: unknown) => { if (making.has(path)) console.error(`[previews] no ${profile} copy of ${hit.name}:`, error); })
    .finally(() => making.delete(path));
}

/** The finished copy of a video in the media library, or null. */
export async function lightCopyFile(name: string, profile: LightProfile): Promise<string | null> {
  const hit = await mediaFile(name);
  return hit && existsSync(pathOf(hit, profile)) ? pathOf(hit, profile) : null;
}

/**
 * What there is of the light copy of a video. It is started when the video needs one, or, with `force`,
 * because the browser could not play the video itself.
 */
export async function lightCopy(name: string, profile: LightProfile, force = false): Promise<LightCopy> {
  const hit = await mediaFile(name);
  if (!hit || directoryMediaKind(name) !== 'video') return { status: 'not-needed', reason: 'no-video' };
  const path = pathOf(hit, profile);
  if (making.has(path)) return { status: 'preparing', reason: 'in-progress' };
  if (existsSync(path)) return { status: 'ready', reason: 'prepared' };
  const failed = force ? null : await previousFailure(pathOf(hit, profile, 'proxy-status', 'json'));
  if (failed) return { status: 'failed', ...failed };
  const probe = await readProbe(hit);
  const reason = force ? 'direct-preview-failed' : reasonFor(probe, hit.source.size, profile);
  if (!reason) return { status: 'not-needed', reason: 'source-compatible' };
  if (!await hasSpaceFor(probe.durationMs, profile)) return { status: 'failed', reason, error: NO_SPACE };
  make(hit, profile, reason, probe.durationMs);
  return { status: 'preparing', reason };
}

/** Start the light copies of these files. One that is in neither list plays as it is, or cannot be copied. */
export async function preparePreviews(
  names: readonly string[],
  profile: LightProfile,
): Promise<{ ready: string[]; preparing: string[] }> {
  // Looking at many large files for the first time takes longer than a proxy on the way may wait.
  const inTime = delay(ANSWER_WITHIN_MS, 'preparing' as const, { ref: false });
  const states = await Promise.all(names.map((name) => Promise.race([
    inTime,
    lightCopy(name, profile).then(({ status }) => status, (error: unknown) => {
      console.error(`[previews] could not look at ${name}:`, error);
      return 'failed' as const;
    }),
  ])));
  const having = (state: string) => names.filter((_name, index) => states[index] === state);
  return { ready: having('ready'), preparing: having('preparing') };
}

export async function startPreviews(): Promise<void> {
  setPreviewCacheSize(CACHE_BYTES);
  const folder = dirname(previewCachePath('any', { size: 0, mtimeMs: 0 }, 'proxy', 'mp4'));
  for (const name of (await entriesOf(folder)).filter((entry) => /\.tmp\.\w+$/.test(entry))) {
    const info = await stat(join(folder, name)).catch(() => null);
    if (info && info.mtimeMs + STALE_MS < Date.now()) await removeLeftover(join(folder, name));
  }
}

export async function stopPreviews(): Promise<void> {
  const leases = [...making.values()];
  making.clear();
  for (const { release } of leases) release();
  await Promise.allSettled(leases.map(({ promise }) => promise));
}
