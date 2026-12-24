// Whether the service can work, and what it is doing. Nothing here is about the content of a project.
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import appPackage from '../../package.json' with { type: 'json' };
import { listExternalProjects } from '../external-agent/projects.ts';
import { uploadDir } from '../media-dir.ts';
import { resolveMaxActiveExports } from '../plugins/export-runtime.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { runtimeProfile } from '../runtime-profile.ts';
import { countPendingActions } from './agent-actions.ts';
import { configuredProviders } from './agent-models.ts';
import { countPendingQuestions } from './agent-questions.ts';
import { DEFAULT_LIMITS, freeBytes } from './job-limits.ts';
import type { Job } from './job-record.ts';
import { MAX_UNFINISHED, unfinishedJobs } from './jobs.ts';
import { countPendingProposals } from './proposals.ts';

export interface ServiceCheck {
  readonly name: string;
  readonly ok: boolean;
  /** What to do when it is not. */
  readonly hint?: string;
}

export interface Readiness {
  readonly ok: boolean;
  readonly checks: readonly ServiceCheck[];
}

export interface ServiceStatus extends Readiness {
  readonly version: string;
  readonly uptimeSeconds: number;
  /** Free space where the library, the media and temporary files are, which may be the same disk. Null if unknown. */
  readonly freeDiskBytes: Readonly<Record<'library' | 'media' | 'temporary', number | null>>;
  readonly jobs: {
    readonly running: number;
    readonly queued: number;
    readonly unfinished: ReadonlyArray<Pick<Job, 'id' | 'projectId' | 'kind' | 'status' | 'progress' | 'createdAt' | 'createdBy'>>;
  };
  /**
   * What nobody has decided or answered yet, of all projects. An approval is an external action or a
   * proposed edit. Null if the library cannot be read.
   */
  readonly waiting: { readonly approvals: number; readonly questions: number } | null;
  /** Of the built-in agent, which needs one. Never their keys. */
  readonly modelProviders: readonly string[];
  readonly limits: {
    readonly unfinishedJobs: number;
    readonly unfinishedJobsPerProject: number;
    readonly activeExports: number;
    readonly attemptSeconds: number;
    readonly jobMemoryBytes: number;
    /** Below this, jobs are stopped and the service does not count as ready. */
    readonly minFreeDiskBytes: number;
  };
}

/** Before the service has taken over its library, and once it is about to stop. */
export const NOT_RUNNING: Readiness = {
  ok: false,
  checks: [{ name: 'service', ok: false, hint: 'The service is starting or stopping. Try again shortly.' }],
};

/** Rejects if nothing can be written to this folder. */
async function probeWritable(folder: string): Promise<void> {
  await rmdir(await mkdtemp(join(folder, '.occ-probe-')));
}

async function freeDiskSpace(): Promise<Record<'library' | 'media' | 'temporary', number>> {
  const [library, media, temporary] = await Promise.all([runtimeProfile().rootDir, uploadDir(), tmpdir()].map(freeBytes));
  return { library: library!, media: media!, temporary: temporary! };
}

/** What failed last time. The log has the reason once, not for every request. */
const failing = new Set<string>();
function reportFailure(name: string, message: string, error: unknown): void {
  if (!failing.has(name)) console.error(`[headless] ${message}:`, error);
  failing.add(name);
}

export async function readiness(): Promise<Readiness> {
  const checks = await Promise.all(([
    ['database', 'The project database cannot be read. Read the log with "occ logs" and check the disk of the library.', async () => {
      await getStoredEntry('projects');
    }],
    ['storage', 'Files cannot be written to the library, the media folder or the temporary folder. Check their permissions and disks.', async () => {
      await Promise.all([runtimeProfile().rootDir, uploadDir(), tmpdir()].map(probeWritable));
    }],
    ['disk', 'Less than 1 GiB is free where the library, the media or temporary files are. Delete exports or free some space.', async () => {
      if (Math.min(...Object.values(await freeDiskSpace())) < DEFAULT_LIMITS.freeDiskBytes) throw new Error('less than 1 GiB is free');
    }],
  ] as const).map(async ([name, hint, check]) => {
    try {
      await check();
      failing.delete(name);
      return { name, ok: true };
    } catch (error) {
      reportFailure(name, `not ready, because the check "${name}" failed`, error);
      return { name, ok: false, hint };
    }
  }));
  return { ok: checks.every(({ ok }) => ok), checks };
}

/** Only of projects that clients can open: nobody can decide about one in the trash. */
async function waitingRequests(): Promise<ServiceStatus['waiting']> {
  try {
    const projectIds = (await listExternalProjects()).map(({ id }) => id);
    const [actions, proposals, questions] = await Promise.all([
      countPendingActions(projectIds), countPendingProposals(projectIds), countPendingQuestions(projectIds),
    ]);
    failing.delete('waiting');
    return { approvals: actions + proposals, questions };
  } catch (error) {
    reportFailure('waiting', 'could not count what waits for somebody', error);
    return null;
  }
}

export async function serviceStatus(): Promise<ServiceStatus> {
  const unfinished = unfinishedJobs();
  const count = (status: Job['status']) => unfinished.filter((job) => job.status === status).length;
  const free = await freeDiskSpace();
  const known = (bytes: number) => (Number.isFinite(bytes) ? bytes : null);
  return {
    ...await readiness(),
    version: appPackage.version,
    uptimeSeconds: Math.floor(process.uptime()),
    freeDiskBytes: { library: known(free.library), media: known(free.media), temporary: known(free.temporary) },
    jobs: {
      running: count('running'),
      queued: count('queued'),
      unfinished: unfinished.map(({ id, projectId, kind, status, progress, createdAt, createdBy }) => (
        { id, projectId, kind, status, progress, createdAt, createdBy }
      )),
    },
    waiting: await waitingRequests(),
    modelProviders: configuredProviders(),
    limits: {
      unfinishedJobs: MAX_UNFINISHED.library,
      unfinishedJobsPerProject: MAX_UNFINISHED.project,
      activeExports: resolveMaxActiveExports(),
      attemptSeconds: DEFAULT_LIMITS.attemptMs / 1000,
      jobMemoryBytes: Math.floor(DEFAULT_LIMITS.memoryBytes),
      minFreeDiskBytes: DEFAULT_LIMITS.freeDiskBytes,
    },
  };
}
