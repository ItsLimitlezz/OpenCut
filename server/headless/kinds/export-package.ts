// Exports that are more than the timeline as one file: its motion graphics with transparency, an editing
// project together with them, and a draft for JianYing and CapCut. This part checks the request and freezes
// what the worker needs; export-package-task.ts does the work.
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { type NleFormat, timelineToFcpxml } from '../../../src/export/fcpxml.ts';
import { type JianyingDraftPayload, jianyingDraftPayload } from '../../../src/export/jianyingDraftRequest.ts';
import { motionGraphicRenderFilename, motionGraphicRenderKey } from '../../../src/export/motionGraphicRefs.ts';
import type { ProjectDoc, Timeline, TimelineItem, TimelineState } from '../../../src/editor/types.ts';
import { motionGraphicExport } from '../../../src/media/assetExport.ts';
import { clipState } from '../../../src/media/clipExport.ts';
import { sanitizeFileName } from '../../file-name.ts';
import { uploadDir, resolveUploadFile } from '../../media-dir.ts';
import { EXPORT_MEDIA } from '../../plugins/export-plan.ts';
import { materializedReference } from '../../plugins/export-reference-materialization.ts';
import { acceptExportSubmission } from '../../plugins/export-submission.ts';
import { resolveProductAsset } from '../../product-assets.ts';
import { runtimeProfile } from '../../runtime-profile.ts';
import { downloadName } from '../artifacts.ts';
import { ApiError } from '../contract.ts';
import { DEFAULT_LIMITS, freeBytes } from '../job-limits.ts';
import { removeLeftover } from '../records.ts';

export const PACKAGE_FORMATS = ['motion_graphics', 'fcpxml', 'jianying'] as const;
export type PackageFormat = (typeof PACKAGE_FORMATS)[number];
/** The ones that can be transparent. */
export type GraphicCodec = 'prores' | 'vp8';

export interface PackageSettings {
  readonly name?: string;
  readonly codec?: string;
  readonly itemIds?: readonly string[];
  readonly assetId?: string;
  readonly nle?: 'premiere' | 'resolve';
}

/** One graphic that the worker renders. */
export interface Graphic {
  /** Its name in the archive. */
  readonly file: string;
  readonly state: TimelineState;
}

export type PackageInput =
  | { readonly format: 'motion_graphics'; readonly codec: GraphicCodec; readonly graphics: readonly Graphic[] }
  | {
    readonly format: 'fcpxml';
    readonly nle: NleFormat;
    readonly title: string;
    readonly file: string;
    readonly timeline: TimelineState;
    /** In the order of `graphics`. */
    readonly keys: readonly string[];
    readonly graphics: readonly Graphic[];
  }
  | { readonly format: 'jianying'; readonly draftName: string; readonly payload: JianyingDraftPayload };

export interface AcceptedPackage {
  readonly input: PackageInput;
  readonly name: string;
  readonly totalFrames?: number;
  readonly leftovers: readonly string[];
}

/** Settings that fit one format would be ignored by another, and nobody would hear of it. */
const SETTINGS: Record<PackageFormat, readonly string[]> = {
  motion_graphics: ['codec', 'itemIds', 'assetId'],
  fcpxml: ['nle'],
  jianying: [],
};

export function assertPackageSettings(format: string | undefined, settings: object): void {
  const refuse = (name: string) => { throw new ApiError('invalid_request', `${name} does not apply to exports with format=${format ?? 'video'}.`); };
  const given = Object.entries(settings).flatMap(([name, value]) => (value === undefined || name === 'format' || name === 'name' ? [] : [name]));
  const known = SETTINGS[format as PackageFormat];
  for (const name of given) {
    if (known ? !known.includes(name) : Object.values(SETTINGS).some((names) => names.includes(name) && name !== 'codec')) refuse(name);
  }
}

/**
 * The file behind the source of a clip: an upload of this library or a file that comes with the app.
 * Never any other path, because what it finds leaves the server.
 */
export function mediaFileOf(source: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(source.split(/[?#]/, 1)[0]!);
  } catch {
    return null;
  }
  const uploads = '/media/uploads/';
  if (!path.startsWith(uploads)) return path.startsWith('/') ? resolveProductAsset(path) : null;
  const name = path.slice(uploads.length);
  return materializedReference(uploadDir(), name) ?? resolveUploadFile(name);
}

/** Keeps names apart also where upper and lower case are the same. */
export function uniqueNames(): (name: string) => string {
  const taken = new Set<string>();
  return (name) => {
    const extension = extname(name);
    let free = name;
    for (let n = 2; taken.has(free.toLowerCase()); n += 1) free = `${name.slice(0, name.length - extension.length)} (${n})${extension}`;
    taken.add(free.toLowerCase());
    return free;
  };
}

/** A name that Windows takes too, for a folder or a file without its extension. */
export function portableName(name: string, fallback: string): string {
  return sanitizeFileName(name, fallback).slice(0, 60).replace(/[. ]+$/, '').replace(/^[-. ]+/, '') || fallback;
}

/** The graphics one by one at frame 0, with local copies of remote media. */
async function freezeGraphics(timeline: TimelineState, items: readonly TimelineItem[], names: readonly string[], signal: AbortSignal) {
  const state = { ...timeline, transitions: [], markers: [], selectedId: null, items: items.map((item) => ({ ...item, startFrame: 0 })) };
  const { plan, materializedPaths } = await acceptExportSubmission({ state }, { signal, outputDirectory: runtimeProfile().rootDir });
  return {
    graphics: plan.state.items.map((item, index): Graphic => ({ file: names[index]!, state: clipState(plan.state, item) })),
    totalFrames: items.reduce((sum, { durationInFrames }) => sum + durationInFrames, 0),
    leftovers: materializedPaths,
  };
}

function chosenGraphics(doc: ProjectDoc, timeline: Timeline, { itemIds, assetId }: PackageSettings): { state: TimelineState; items: TimelineItem[] } {
  if (assetId !== undefined) {
    if (itemIds) throw new ApiError('invalid_request', 'Give either itemIds or assetId.');
    const asset = doc.assets.find(({ id, kind, code }) => id === assetId && kind === 'motion-graphic' && code);
    if (!asset) throw new ApiError('not_found', `No motion graphic ${assetId} in the media pool of this project.`);
    const { state, item } = motionGraphicExport(asset, timeline.fps);
    return { state, items: [item] };
  }
  if (!itemIds) {
    const items = timeline.items.filter(({ kind }) => kind === 'motion-graphic');
    if (!items.length) throw new ApiError('export_rejected', 'This timeline has no motion graphics.');
    return { state: timeline, items };
  }
  const items = itemIds.map((wanted) => {
    const item = timeline.items.find(({ id }) => id === wanted);
    if (!item) throw new ApiError('not_found', `No item ${wanted} in this timeline.`);
    if (item.kind !== 'motion-graphic' && item.kind !== 'text') {
      throw new ApiError('invalid_request', `Item ${wanted} is neither a motion graphic nor a text.`);
    }
    return item;
  });
  return { state: timeline, items };
}

async function acceptGraphics(doc: ProjectDoc, timeline: Timeline, settings: PackageSettings, signal: AbortSignal): Promise<AcceptedPackage> {
  const codec = settings.codec ?? 'prores';
  if (codec !== 'prores' && codec !== 'vp8') throw new ApiError('invalid_request', 'codec must be prores or vp8 for motion graphics; the others have no transparency.');
  const { ext } = EXPORT_MEDIA[codec];
  const { state, items } = chosenGraphics(doc, timeline, settings);
  const unique = uniqueNames();
  const names = items.map(({ name }) => unique(downloadName(portableName(name, 'clip'), ext)));
  const { graphics, totalFrames, leftovers } = await freezeGraphics(state, items, names, signal);
  return {
    input: { format: 'motion_graphics', codec, graphics },
    name: items.length > 1 ? downloadName(`${settings.name ?? 'export'}-mg`, 'zip') : downloadName(settings.name ?? names[0]!, ext),
    totalFrames,
    leftovers,
  };
}

/** Where a file was on somebody's computer says nothing on another one, and is nobody else's business. */
function withoutOriginalPaths<T extends { readonly originalFilePath?: string }>({ originalFilePath: _path, ...rest }: T): Omit<T, 'originalFilePath'> {
  return rest;
}

async function acceptFcpxml(doc: ProjectDoc, timeline: Timeline, { name = 'export', nle }: PackageSettings, signal: AbortSignal): Promise<AcceptedPackage> {
  const sources = new Set(timeline.items.map(({ src }) => src));
  const clean = {
    ...timeline,
    items: timeline.items.map(withoutOriginalPaths),
    // For the names and lengths of the files.
    assets: doc.assets.filter(({ src }) => sources.has(src)).map(withoutOriginalPaths),
  } as Timeline;
  const nleFormat: NleFormat = nle === 'resolve' ? 'fcp_xml_resolve' : 'fcp_xml';
  timelineToFcpxml(clean, { title: name, nleFormat }); // Says now what it cannot write.
  // Clips that show the same are rendered once.
  const unique = new Map(clean.items.filter(({ kind }) => kind === 'motion-graphic').map((item) => [motionGraphicRenderKey(item), item]));
  const keys = [...unique.keys()];
  const frozen = keys.length ? await freezeGraphics({ ...clean, assets: undefined }, [...unique.values()], keys.map(motionGraphicRenderFilename), signal) : undefined;
  const base = `${name}-${nle ?? 'premiere'}`;
  return {
    input: {
      format: 'fcpxml', nle: nleFormat, title: name, file: downloadName(base, 'fcpxml'), timeline: clean, keys, graphics: frozen?.graphics ?? [],
    },
    name: downloadName(base, 'zip'),
    totalFrames: frozen?.totalFrames,
    leftovers: frozen?.leftovers ?? [],
  };
}

/** The media goes into the archive as it is, so its size is known before anything starts. */
export async function assertSpaceFor(sources: readonly string[], folder: string): Promise<void> {
  const files = new Set(sources.flatMap((source) => mediaFileOf(source) ?? []));
  const sizes = await Promise.all([...files].map((file) => stat(file).then(({ size }) => size, () => 0)));
  const needed = sizes.reduce((sum, size) => sum + size, 0);
  const free = await freeBytes(folder) - DEFAULT_LIMITS.freeDiskBytes;
  if (needed <= free) return;
  const gib = (bytes: number) => `${(Math.max(0, bytes) / 1024 ** 3).toFixed(1)} GiB`;
  throw new ApiError('storage_full', `The draft holds ${gib(needed)} of media, but the server has only ${gib(free)} to spare. Free some space, then try again.`);
}

async function acceptJianying(doc: ProjectDoc, timeline: Timeline, { name = 'export' }: PackageSettings, signal: AbortSignal): Promise<AcceptedPackage> {
  // As audio, because no picture of the whole timeline is rendered that would need space.
  const { plan, materializedPaths } = await acceptExportSubmission(
    { project: doc, timelineId: timeline.id, state: timeline, format: 'audio' },
    { signal, outputDirectory: runtimeProfile().rootDir },
  );
  try {
    const payload = jianyingDraftPayload({ ...plan.project!, activeTimelineId: timeline.id });
    if (payload.items.every(({ kind }) => kind === 'audio')) {
      throw new ApiError('export_rejected', 'A draft needs at least one video, picture or motion graphic on the timeline.');
    }
    await assertSpaceFor(payload.items.map(({ src }) => src), runtimeProfile().rootDir);
    const graphics = payload.items.filter(({ kind }) => kind === 'graphic');
    return {
      input: { format: 'jianying', draftName: portableName(name, 'OpenChatCut'), payload },
      name: downloadName(`${name}-jianying`, 'zip'),
      ...(graphics.length ? { totalFrames: graphics.reduce((sum, { graphic }) => sum + graphic!.item.durationInFrames, 0) } : {}),
      leftovers: materializedPaths,
    };
  } catch (error) {
    await Promise.all(materializedPaths.map(removeLeftover));
    throw error;
  }
}

export function acceptPackage(format: PackageFormat, doc: ProjectDoc, timeline: Timeline, settings: PackageSettings, signal: AbortSignal): Promise<AcceptedPackage> {
  if (format === 'motion_graphics') return acceptGraphics(doc, timeline, settings, signal);
  if (format === 'fcpxml') return acceptFcpxml(doc, timeline, settings, signal);
  return acceptJianying(doc, timeline, settings, signal);
}
