// Deletes a project from the trash for good. One transaction decides: before it the project is whole and in the
// trash, after it the project is gone, and what is left of it goes now or at the next start.
import { cancelRunRecovery, purgeRunRecoveryForProject } from '../agent-runs/run-recovery-runtime.ts';
import { cancelRun, isRunTerminal, recoverServerRuns } from '../agent-runs/store.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { purgeStoredProject } from '../plugins/project-store.ts';
import { listUploads, MediaUsage, scanLibrary } from '../storage/media-usage.ts';
import { clearSemanticVectors, semanticVectorsAvailable } from '../storage/semantic-vectors.ts';
import { agentRuns, isOver } from './agent-run-record.ts';
import { cancelAgentRun } from './agent-runs.ts';
import { ApiError } from './contract.ts';
import { cancelJobsOf } from './jobs.ts';
import { withProjectLock } from './lock.ts';
import { deleteUnusedMedia } from './media-cleanup.ts';
import { forgetPurged, purgedProjects, rememberPurged } from './purged-media.ts';
import { removeRecordsOf } from './records.ts';

async function requireTrashed(projectId: string): Promise<void> {
  const project = (await listExternalProjects(true)).find(({ id }) => id === projectId);
  if (!project) throw new ApiError('not_found', `No project ${projectId}.`);
  // Somebody may be working in it: from the trash it is gone for them first.
  if (!project.deletedAt) throw new ApiError('conflict', 'Move the project to the trash before you delete it for good.');
}

/** Nothing new starts in a project that is in the trash. */
async function endWork(projectId: string): Promise<void> {
  // First, because a run waits for its jobs and takes their end for an answer.
  for (const run of await agentRuns.list(projectId)) if (!isOver(run)) await cancelAgentRun(projectId, run.id);
  // Those of the agent in a browser.
  for (const run of await recoverServerRuns(projectId)) {
    if (isRunTerminal(run)) continue;
    await cancelRun(run);
    cancelRunRecovery(run);
  }
  await cancelJobsOf(projectId).catch((error: unknown) => {
    if (!(error instanceof ApiError && error.code === 'unavailable')) throw error;
    throw new ApiError('unavailable', 'A job of this project is still stopping, so nothing was deleted. Try again in a minute.');
  });
}

async function mediaOf(projectId: string): Promise<string[]> {
  const names = (await listUploads()).map(({ name }) => name);
  const usage = new MediaUsage(names);
  await scanLibrary(usage, projectId);
  return names.filter((name) => usage.has(name));
}

/** What no transaction covers. Repeating it does no harm. */
async function clearAway(projectId: string): Promise<void> {
  const failed = (error: unknown) => console.error(`[headless] could not remove everything of the deleted project ${projectId}. The service tries again within an hour:`, error);
  try { purgeRunRecoveryForProject(projectId); } catch (error) { failed(error); }
  try { if (semanticVectorsAvailable()) clearSemanticVectors(projectId); } catch (error) { failed(error); }
  await removeRecordsOf([projectId]).catch(failed);
}

/**
 * Delete a project that is in the trash, with everything that belongs to it. `people` had a role in it. Its
 * media stays for a day, see purged-media.ts. Fails without a change while a job of it cannot be stopped.
 */
export async function purgeProject(projectId: string, people: readonly string[]): Promise<void> {
  await requireTrashed(projectId);
  await endWork(projectId);
  await withProjectLock(projectId, async () => {
    await requireTrashed(projectId); // Somebody may have restored it meanwhile.
    const media = { at: Date.now(), names: await mediaOf(projectId), people };
    await purgeStoredProject(projectId, (store) => rememberPurged(store, projectId, media));
  });
  await clearAway(projectId);
}

/** At start and every hour: ends what was interrupted, and deletes the media whose day has passed. */
export async function finishPurges(): Promise<void> {
  const { all, over } = await purgedProjects();
  for (const projectId of all) await clearAway(projectId);
  for (const [projectId, { names }] of over) {
    // What could not be deleted shows up when an administrator cleans up.
    await deleteUnusedMedia(names);
    await forgetPurged(projectId);
  }
}
