// Brings a project package to the server: an empty project first, then its media, and the document last, so
// that it never names a file that is not there. A failure moves the unfinished project to the trash.
import { idbGet } from '../persist/mediaBlobDatabase';
import { discardMediaBlobImport } from '../persist/mediaBlobStore';
import { rewriteProjectMediaSrcs } from '../persist/projectMediaSrcs';
import { portableProposalRecord } from '../persist/projectProposalTransfer';
import { docFromTimeline } from '../persist/projectStore';
import type { ProjectMeta } from '../persist/projectStoreCoordinators';
import type { StagedProjectImport } from '../persist/projectTransfer';
import type { ProjectDoc } from '../editor/types';
import { windowId } from './drafts';
import { callOperation, HEADLESS_API, hostedHeaders, OperationError } from './headlessClient';
import { hostedPage } from './hostedMode';
import { createHostedProject, updateHostedProject } from './hostedProjects';
import { codeOf, retryAfter } from './retry';

/** What the server takes at once: UPLOAD_CHUNK_BYTES in server/headless/contract.ts. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const TRIES = 6;

interface Upload { readonly id: string; readonly receivedBytes: number }

/** Returns how much the server has. */
async function putChunk(projectId: string, { id, receivedBytes }: Upload, blob: Blob): Promise<number> {
  const response = await fetch(`${HEADLESS_API}/uploads/${projectId}/${id}?offset=${receivedBytes}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream', ...hostedHeaders() },
    body: blob.slice(receivedBytes, receivedBytes + CHUNK_BYTES),
  }).catch((error: unknown) => { throw new OperationError('offline', String(error)); });
  const reply = await response.json().catch(() => null) as
    { result?: { upload: Upload }; error?: { code: string; message: string } } | null;
  if (reply?.result) return reply.result.upload.receivedBytes;
  throw new OperationError(reply?.error?.code ?? 'offline', reply?.error?.message ?? `The server did not answer (${response.status}).`);
}

async function upload(projectId: string, blob: Blob, fileName: string, sha256: string): Promise<string> {
  let { upload: current } = await callOperation<{ upload: Upload }>('create_upload', {
    projectId, fileName, sizeBytes: blob.size,
  });
  const { id: uploadId } = current;
  for (let failures = 0; current.receivedBytes < blob.size;) {
    try {
      current = { id: uploadId, receivedBytes: await putChunk(projectId, current, blob) };
      failures = 0;
    } catch (error) {
      failures += 1;
      if (codeOf(error) !== 'offline' || failures === TRIES) throw error;
      await new Promise((resolve) => { setTimeout(resolve, retryAfter(failures)); });
      // The chunk may have arrived and only the answer got lost.
      ({ upload: current } = await callOperation<{ upload: Upload }>('get_upload', { projectId, uploadId }).catch(() => ({ upload: current })));
    }
  }
  await callOperation('complete_upload', { projectId, uploadId, sha256 });
  return (await callOperation('publish_upload', { projectId, uploadId })).src;
}

async function saveInto(projectId: string, doc: ProjectDoc): Promise<void> {
  const clientId = await windowId();
  const { revision } = await callOperation('open_project', { projectId });
  const { epoch } = await callOperation('claim_writer', { projectId, clientId, expectedRevision: revision });
  try {
    await callOperation('save_project', { projectId, clientId, epoch, expectedRevision: revision, doc });
  } finally {
    await callOperation('release_writer', { projectId, clientId, epoch }).catch(() => undefined);
  }
}

/** `publish` stores the project with `create`, and then what belongs to it. */
export async function importToServer(
  staged: StagedProjectImport,
  media: NonNullable<StagedProjectImport['mediaImport']>,
  publish: (staged: StagedProjectImport, seam: undefined, create: () => Promise<ProjectMeta>) => Promise<ProjectMeta>,
): Promise<ProjectMeta> {
  try {
    const empty = docFromTimeline({ fps: 30, width: 1920, height: 1080, items: [], selectedId: null });
    const project = await createHostedProject(staged.name, empty);
    try {
      const replacements = new Map<string, string>();
      for (const { src, tempSrc, sha256 } of media.entries) {
        const record = await idbGet(tempSrc);
        if (!record) throw new Error('This browser ran out of space for the media of the package. Free some, then import it again.');
        replacements.set(src, await upload(project.id, record.blob, record.name, sha256));
      }
      const doc = rewriteProjectMediaSrcs(staged.doc, replacements);
      const create = async () => {
        await saveInto(project.id, doc);
        return project;
      };
      if (!hostedPage()?.user.isAdmin) return await create(); // The agent, whose chat a package holds, is for admins.
      const { proposal } = staged;
      return await publish({
        ...staged, doc, ...(proposal ? { proposal: portableProposalRecord(proposal, replacements)! } : {}),
      }, undefined, create);
    } catch (error) {
      await updateHostedProject(project.id, { trashed: true }).catch(() => undefined);
      throw error;
    }
  } finally {
    await discardMediaBlobImport(media.namespace).catch(() => undefined);
  }
}
