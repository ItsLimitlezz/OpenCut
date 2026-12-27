// Which yt-dlp is used, and how a new one comes in. In this order: OPENCHATCUT_YTDLP_PATH, then the newer
// one of what was downloaded into the data folder and what the server image has built in. Whatever is
// downloaded must have the checksum of the official release, and must start, before it is used.
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { LinkProgress, LinkToolStatus } from '../../shared/link-import.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import {
  compareYtDlpVersions, isYtDlpVersion, YT_DLP_DOWNLOADS, YT_DLP_LATEST, YT_DLP_VERSION, ytDlpAsset, type YtDlpAsset,
} from '../../shared/yt-dlp-release.ts';
import { resolveBinaryOverride } from '../media-binaries.ts';
import { streamUploadToFile } from '../plugins/upload-stream.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { safePublicFetch } from '../safe-public-fetch.ts';
import { ISOLATED, runTool, withWorkFolder } from './run.ts';

export const YTDLP_PATH_ENV = 'OPENCHATCUT_YTDLP_PATH';
/** Where the server image has the release of shared/yt-dlp-release.ts. */
export const YTDLP_BUILT_IN_ENV = 'OPENCHATCUT_YTDLP_BUILTIN';

const MAX_TOOL_BYTES = 200 * 1024 * 1024;
const MAX_LIST_BYTES = 256 * 1024;
const FETCH_MS = 10 * 60_000;
/** macOS looks at a new program for a while before it lets it start. */
const START_MS = 2 * 60_000;

export interface LinkTool {
  readonly path: string;
  readonly source: NonNullable<LinkToolStatus['source']>;
  /** Null for a program that the operator chose. */
  readonly version: string | null;
}

/** Replaced in tests. */
export interface ToolSources {
  readonly fetch: (url: string, init: { signal: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;
  readonly pinned?: { readonly version: string; readonly asset: YtDlpAsset };
}
const pinnedAsset = ytDlpAsset(process.platform, process.arch);
const official: ToolSources = {
  fetch: safePublicFetch,
  ...(pinnedAsset ? { pinned: { version: YT_DLP_VERSION, asset: pinnedAsset } } : {}),
};

export class ToolUpdateError extends Error {
  readonly reason: 'unreachable' | 'checksum' | 'broken' | 'unsupported';

  constructor(reason: ToolUpdateError['reason'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolUpdateError';
    this.reason = reason;
  }
}

interface ToolRecord extends YtDlpAsset { readonly version: string }

export const toolFolder = (): string => join(runtimeProfile().rootDir, 'tools', 'yt-dlp');
const recordPath = () => join(toolFolder(), 'current.json');
const programPath = ({ version, name }: ToolRecord) => join(toolFolder(), version, name);

/** Files whose checksum was already looked at, with the state they had then. */
const checked = new Map<string, string>();

async function isIntact(path: string, { bytes, sha256 }: YtDlpAsset): Promise<boolean> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile() || info.size !== bytes) return false;
  const state = `${info.size} ${info.mtimeMs} ${info.ino} ${sha256}`;
  if (checked.get(path) === state) return true;
  if (await sha256File(path).catch(() => '') !== sha256) return false;
  checked.set(path, state);
  return true;
}

async function downloaded(): Promise<LinkTool | null> {
  const record = await readFile(recordPath(), 'utf8').then((text) => JSON.parse(text) as Partial<ToolRecord>, () => null).catch(() => null);
  const { version, name, bytes, sha256 } = record ?? {};
  // A library that was moved here from another kind of computer has the program of that one.
  if (!isYtDlpVersion(version) || typeof name !== 'string' || name !== pinnedAsset?.name || typeof bytes !== 'number' || typeof sha256 !== 'string') return null;
  const path = programPath({ version, name, bytes, sha256 });
  return await isIntact(path, { name, bytes, sha256 }) ? { path, version, source: 'updated' } : null;
}

async function builtIn(): Promise<LinkTool | null> {
  const path = process.env[YTDLP_BUILT_IN_ENV];
  return path && await stat(path).then((info) => info.isFile(), () => false) ? { path, version: YT_DLP_VERSION, source: 'built-in' } : null;
}

/** What is there already. Never fetches anything. */
export async function currentTool(): Promise<LinkTool | null> {
  const override = resolveBinaryOverride(process.env[YTDLP_PATH_ENV], YTDLP_PATH_ENV, YTDLP_PATH_ENV, 'yt-dlp');
  if (override) return { path: override, version: null, source: 'override' };
  const [newer, own] = await Promise.all([downloaded(), builtIn()]);
  if (!newer || !own) return newer ?? own;
  return compareYtDlpVersions(newer.version!, own.version!) < 0 ? own : newer;
}

export async function toolStatus(): Promise<LinkToolStatus> {
  const tool = await currentTool();
  return { version: tool?.version ?? null, source: tool?.source ?? null, canUpdate: tool?.source !== 'override' && !!pinnedAsset };
}

/** The version that the program itself gives. Rejects if it does not start. */
export async function startedVersion(tool: string, folder: string, signal: AbortSignal): Promise<string> {
  const { code, stdout, stderr } = await runTool({
    tool, args: [...ISOLATED, '--version'], workDir: folder, signal: AbortSignal.any([signal, AbortSignal.timeout(START_MS)]),
  });
  if (code !== 0) throw new Error(`yt-dlp ended with code ${code}: ${stderr.trim().slice(-300)}`);
  return stdout.trim();
}

async function fetched(sources: ToolSources, url: string, signal: AbortSignal, headers?: Record<string, string>): Promise<Response> {
  let response: Response;
  try {
    response = await sources.fetch(url, { signal, headers: { 'User-Agent': 'openchatcut-import/1.0', ...headers } });
  } catch (error) {
    signal.throwIfAborted();
    throw new ToolUpdateError('unreachable', `${new URL(url).host} could not be reached`, { cause: error });
  }
  if (response.ok && response.body) return response;
  await response.body?.cancel().catch(() => undefined);
  throw new ToolUpdateError('unreachable', `${new URL(url).host} answered ${response.status}`);
}

async function smallText(response: Response): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_LIST_BYTES) throw new ToolUpdateError('unreachable', 'the list of the release is too long');
  }
  return text;
}

/** `expected.bytes` is only known for the release that this version of the app was tested with. */
async function install(
  sources: ToolSources, version: string, expected: Pick<YtDlpAsset, 'name' | 'sha256'> & { bytes?: number },
  signal: AbortSignal, onProgress?: (progress: LinkProgress) => void,
): Promise<LinkTool> {
  return withWorkFolder(toolFolder(), async (folder) => {
    const fresh = join(folder, version);
    const program = join(fresh, expected.name);
    await mkdir(fresh);
    const response = await fetched(sources, `${YT_DLP_DOWNLOADS}/${version}/${expected.name}`, signal);
    const total = Number(response.headers.get('content-length')) || expected.bytes;
    let bytes = 0;
    const body = Readable.fromWeb(response.body as WebReadableStream).on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      onProgress?.({ phase: 'tool', bytes, ...(total ? { ratio: Math.min(1, bytes / total) } : {}) });
    });
    const file = await streamUploadToFile(body, program, MAX_TOOL_BYTES);
    if (file.contentHash !== expected.sha256) {
      throw new ToolUpdateError('checksum', `${expected.name} ${version} does not have the checksum of the official release`);
    }
    await chmod(program, 0o755);
    const own = await startedVersion(program, folder, signal).catch((error: unknown) => {
      signal.throwIfAborted();
      throw new ToolUpdateError('broken', `yt-dlp ${version} does not start here`, { cause: error });
    });
    if (own !== version) throw new ToolUpdateError('broken', `yt-dlp ${version} says that it is ${own.slice(0, 40)}`);

    const record: ToolRecord = { version, name: expected.name, bytes: file.bytes, sha256: expected.sha256 };
    const before = await downloaded();
    const place = join(toolFolder(), version);
    if (!await isIntact(programPath(record), record)) {
      await rm(place, { recursive: true, force: true });
      await rename(fresh, place);
    }
    // The switch, in one step. Until here the program from before stays in use.
    const note = join(toolFolder(), `.${randomUUID()}.json`);
    await writeFile(note, `${JSON.stringify(record, null, 2)}\n`);
    await rename(note, recordPath());
    // An import may be running with the program from before, so that one goes with the next update.
    for (const name of await readdir(toolFolder())) {
      if (isYtDlpVersion(name) && name !== version && name !== before?.version) {
        await rm(join(toolFolder(), name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return { path: programPath(record), version, source: 'updated' };
  });
}

let installing: Promise<unknown> = Promise.resolve();
/** One at a time. */
function queued<Result>(work: () => Promise<Result>): Promise<Result> {
  const next = installing.then(work, work);
  installing = next.catch(() => undefined);
  return next;
}

/** The program to use. Where there is none, as in the desktop app at first, it fetches the release that this version was tested with. */
export async function ensureTool(
  signal: AbortSignal, onProgress?: (progress: LinkProgress) => void, sources: ToolSources = official,
): Promise<LinkTool> {
  const tool = await currentTool();
  if (tool) return tool;
  const { pinned } = sources;
  if (!pinned) throw new ToolUpdateError('unsupported', `there is no yt-dlp for ${process.platform} ${process.arch}`);
  return queued(async () => await currentTool()
    ?? install(sources, pinned.version, pinned.asset, AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)]), onProgress));
}

/** Fetches the newest official release if it is newer. `updated` says whether that was so. */
export async function updateTool(
  signal: AbortSignal, onProgress?: (progress: LinkProgress) => void, sources: ToolSources = official,
): Promise<LinkToolStatus & { readonly updated: boolean }> {
  return queued(async () => {
    const limited = AbortSignal.any([signal, AbortSignal.timeout(FETCH_MS)]);
    const before = await currentTool();
    const asset = sources.pinned?.asset;
    if (before?.source === 'override' || !asset) throw new ToolUpdateError('unsupported', `${YTDLP_PATH_ENV} says which yt-dlp is used, so the app does not update it`);
    const release = JSON.parse(await smallText(await fetched(sources, YT_DLP_LATEST, limited, { Accept: 'application/vnd.github+json' }))) as { tag_name?: unknown };
    const version = release.tag_name;
    if (!isYtDlpVersion(version)) throw new ToolUpdateError('unreachable', 'the newest release has no version');
    const isNewer = !before?.version || compareYtDlpVersions(version, before.version) > 0;
    if (isNewer) {
      const sums = await smallText(await fetched(sources, `${YT_DLP_DOWNLOADS}/${version}/SHA2-256SUMS`, limited));
      const sha256 = sums.split('\n').map((line) => /^([\da-f]{64}) [ *](\S+)\s*$/.exec(line)).find((match) => match?.[2] === asset.name)?.[1];
      if (!sha256) throw new ToolUpdateError('checksum', `the release ${version} has no checksum for ${asset.name}`);
      await install(sources, version, { name: asset.name, sha256 }, limited, onProgress);
    }
    return { ...await toolStatus(), updated: isNewer };
  });
}
