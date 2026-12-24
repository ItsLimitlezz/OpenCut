import { randomUUID } from 'node:crypto';
import { getStoredEntry, withAtomicProjectStore } from '../plugins/project-store.ts';
import { DELETED_PROJECTS_KV_KEY } from '../storage/sqlite-migration.ts';
import { CURRENT_PROJECT_VERSION } from '../../shared/project-version.ts';

interface ProjectMeta {
  id: string;
  name: string;
  updatedAt: number;
  deletedAt?: number;
  description?: string;
}

function projectMetas(value: unknown): ProjectMeta[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is ProjectMeta => (
    !!entry
    && typeof entry === 'object'
    && typeof (entry as ProjectMeta).id === 'string'
    && typeof (entry as ProjectMeta).name === 'string'
    && typeof (entry as ProjectMeta).updatedAt === 'number'
  ));
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : fallback;
}

function emptyProject(args: Record<string, unknown>, timelineName: string): unknown {
  const timelineId = `tl_${randomUUID()}`;
  const timeline = {
    id: timelineId,
    name: timelineName,
    order: 0,
    fps: positiveNumber(args.fps, 30),
    width: positiveNumber(args.compositionWidth, 1920),
    height: positiveNumber(args.compositionHeight, 1080),
    items: [],
    selectedId: null,
    trackOrder: ['track_v1'],
    tracks: { track_v1: { kind: 'video' } },
  };
  return {
    version: CURRENT_PROJECT_VERSION,
    assets: [],
    mediaFolders: [],
    timelines: [timeline],
    activeTimelineId: timelineId,
  };
}

/** Projects that were deleted for good. One in the trash is not among them. */
export async function purgedProjectIds(): Promise<string[]> {
  return Object.keys((await getStoredEntry(DELETED_PROJECTS_KV_KEY)).value ?? {});
}

/** Most recently changed first. Projects deleted for good are left out even where a
 *  deletion that was cut short still lists them. */
export async function listExternalProjects(includeDeleted = false): Promise<ProjectMeta[]> {
  const [listed, purged] = await Promise.all([getStoredEntry('projects'), purgedProjectIds()]);
  return projectMetas(listed.value)
    .filter((project) => (includeDeleted || !project.deletedAt) && !purged.includes(project.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function createExternalProject(
  args: Record<string, unknown>,
  timelineName = '序列 1',
  doc = emptyProject(args, timelineName),
): Promise<ProjectMeta> {
  const name = String(args.name ?? '').trim() || 'External MCP Project';
  const description = String(args.description ?? '').trim();
  const meta: ProjectMeta = {
    id: randomUUID(),
    name,
    updatedAt: Date.now(),
    ...(description ? { description } : {}),
  };
  // One transaction: two clients creating projects at once must both stay listed.
  await withAtomicProjectStore((store) => {
    const listed = store.readEntry('projects').value;
    store.writeEntry(`project:${meta.id}`, doc);
    store.writeEntry('projects', [meta, ...(Array.isArray(listed) ? listed : [])]);
  });
  return meta;
}
