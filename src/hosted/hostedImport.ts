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
import { callOperation } from './headlessClient';
import { hostedPage } from './hostedMode';
import { createHostedProject, updateHostedProject } from './hostedProjects';
import { uploadHostedFile } from './hostedUpload';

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
      for (const { src, tempSrc } of media.entries) {
        const record = await idbGet(tempSrc);
        if (!record) throw new Error('This browser ran out of space for the media of the package. Free some, then import it again.');
        replacements.set(src, (await uploadHostedFile(new File([record.blob], record.name), undefined, { projectId: project.id })).src);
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
