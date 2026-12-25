// Exports of the hosted editor. The server renders them, so they go on when this window closes, and their
// files stay on the server until somebody deletes them.
import type { ExportJobStore, StartBackgroundExport } from '../export/backgroundExportStore';
import { exportMediaExtension } from '../export/exportMediaExtension';
import type { ExportPhase, UseExportWorkflowOptions } from '../export/exportWorkflowTypes';
import type { t as translate } from '../i18n/locale';
import { flushBeforeStorageRelocation } from '../persist/storageRelocation';
import { callOperation } from './headlessClient';
import { createPatience, within } from './patience';

type Translate = typeof translate;

/** A job as the server describes it. */
interface ExportJob {
  readonly id: string;
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  readonly phase?: string;
  readonly progress: number;
  readonly processedFrames?: number;
  readonly totalFrames?: number;
  readonly name?: string;
  readonly createdAt: number;
  readonly artifactId?: string;
  readonly error?: { readonly message: string };
}

/** A finished export on the server. */
export interface HostedArtifact {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
  readonly downloadPath: string;
}

export async function listHostedExports(projectId: string, signal?: AbortSignal): Promise<readonly HostedArtifact[]> {
  return (await callOperation<{ artifacts: HostedArtifact[] }>('list_artifacts', { projectId }, signal)).artifacts;
}

export async function deleteHostedExport(projectId: string, artifactId: string): Promise<void> {
  await callOperation('delete_artifact', { projectId, artifactId });
}

/** The browser's own download: it streams to disk and can pause and go on. */
function download(path: string): void {
  const link = document.createElement('a');
  link.href = path;
  link.download = ''; // The server names the file.
  link.click();
}

function phaseOf({ status, phase }: ExportJob): ExportPhase {
  if (status === 'queued') return 'queued';
  return phase === 'rendering' || phase === 'finalizing' ? phase : 'preparing';
}

/** Runs `work`, and stops the job on the server when the person cancels, also while its start is on the way. */
async function withCancel<T>(projectId: string, jobId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (signal.aborted) {
      // Not tied to the signal, which has already ended. A job that never began is not found.
      void createPatience().until(() => callOperation('cancel_job', { projectId, jobId })).catch(() => undefined);
    }
    throw error;
  }
}

/** Shows how far a job is until it ends. A lost network only delays this. */
async function follow(
  projectId: string,
  jobId: string,
  { signal, setters }: Parameters<StartBackgroundExport['execute']>[0],
  t: Translate,
): Promise<ExportJob> {
  const show = (job: ExportJob, detail?: string) => setters.setProgress((current) => current && {
    ...current,
    phase: phaseOf(job),
    percent: Math.min(99, Math.max(current.percent, Math.round(job.progress * 100))),
    processedFrames: job.processedFrames,
    totalFrames: job.totalFrames,
    detail,
  });
  const patience = createPatience(signal, (waiting) => {
    if (waiting) setters.setProgress((current) => current && { ...current, detail: t('连接已断开。服务器仍在导出，恢复连接后会继续显示进度。') });
  });
  // For the time that has passed and the time that is left.
  const clock = setInterval(() => setters.setClock(Date.now()), 1000);
  try {
    let waitSeconds = 0; // The first answer at once.
    for (;;) {
      const { job } = await patience.until(() => (
        callOperation<{ job: ExportJob }>('get_job', { projectId, jobId, waitSeconds }, within(30_000, signal))
      ));
      if (job.status === 'completed') return job;
      if (job.status === 'cancelled') throw new DOMException('Export cancelled', 'AbortError');
      if (job.status === 'failed') throw new Error(job.error?.message ?? t('导出失败'));
      show(job);
      waitSeconds = 2;
    }
  } finally {
    clearInterval(clock);
  }
}

function showCompleted({ setters }: Parameters<StartBackgroundExport['execute']>[0], detail: string): void {
  setters.setBusy(null);
  setters.setProgress((current) => current && {
    ...current, phase: 'completed', percent: 100, processedFrames: current.totalFrames, finishedAt: Date.now(), detail,
  });
}

/** Starts an export of what the project shows now. Returns its id, on the server and in the store. */
export function startHostedExport(options: UseExportWorkflowOptions, store: ExportJobStore, t: Translate): string {
  const { projectId, timelineId, base, resolution, fps, state, requestedVideoBitrate } = options;
  const video = options.tab === 'video';
  const codec = video ? options.codec : 'mp3';
  // Chosen here: when an answer gets lost, asking again finds the same job.
  const requestId = crypto.randomUUID();
  store.recover({
    id: requestId,
    createdAt: Date.now(),
    label: `${base}.${exportMediaExtension(video ? 'video' : 'audio', codec)}`,
    targetPath: null,
    execute: (execution) => withCancel(projectId, requestId, execution.signal, async () => {
      const { signal, setters } = execution;
      setters.setRenderEngine('server');
      setters.setBusy(t('准备导出…'));
      // The server exports what it has.
      await flushBeforeStorageRelocation().catch(() => {
        throw new Error(t('最近的修改尚未保存到服务器，因此没有开始导出。请等待保存完成后重试。'));
      });
      signal.throwIfAborted();
      const patience = createPatience(signal);
      await patience.until(() => callOperation('start_export', {
        projectId, requestId, codec, format: video ? 'video' : 'audio', name: base,
        ...(timelineId ? { timelineId } : {}),
        ...(video ? {
          resolution,
          ...(fps === state.fps ? {} : { fps }),
          ...(requestedVideoBitrate === undefined ? {} : { videoBitrate: requestedVideoBitrate }),
        } : {}),
      }, signal));
      const { artifactId } = await follow(projectId, requestId, execution, t);
      const { artifact } = await patience.until(() => (
        callOperation<{ artifact: HostedArtifact }>('get_artifact', { projectId, artifactId }, signal)
      ));
      download(artifact.downloadPath);
      showCompleted(execution, t('下载已开始。文件保留在服务器上，可随时从“导出历史”再次下载。'));
    }),
  });
  return requestId;
}

/** Shows the exports that still run, also those that somebody else or an earlier visit began. */
export async function recoverHostedExports(projectId: string, store: ExportJobStore, t: Translate, signal: AbortSignal): Promise<void> {
  const { jobs } = await createPatience(signal).until(() => (
    callOperation<{ jobs: ExportJob[] }>('list_jobs', { projectId, kind: 'export' }, signal)
  ));
  for (const job of jobs.filter(({ status }) => status === 'queued' || status === 'running').reverse()) {
    store.recover({
      id: job.id,
      createdAt: job.createdAt,
      label: job.name ?? t('导出'),
      targetPath: null,
      execute: (execution) => withCancel(projectId, job.id, execution.signal, async () => {
        execution.setters.setRenderEngine('server');
        execution.setters.setBusy(t('准备导出…'));
        await follow(projectId, job.id, execution, t);
        showCompleted(execution, t('文件已在服务器上，可从“导出历史”下载。'));
      }),
    });
  }
}
