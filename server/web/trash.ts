// The trash of the web editor, and the media that nothing uses any more. A project is deleted for good only
// from the trash and only by an owner or an admin. The media of everybody is up to the admins.
import type { ServerResponse } from 'node:http';
import type { TrashedProject } from '../../shared/hosted-editor.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { ApiError } from '../headless/contract.ts';
import { deleteUnusedMedia, unusedMedia } from '../headless/media-cleanup.ts';
import { purgeProject } from '../headless/purge.ts';
import { hadPurgedProject } from '../headless/purged-media.ts';
import { type Accounts, ROLE_SCOPES, type WebCall, type WebUser } from './contract.ts';

function sendJson(res: ServerResponse, body: object): void {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const mayPurge = (accounts: Accounts, user: WebUser, projectId: string): boolean => {
  const role = accounts.roleIn(user, projectId);
  return user.isAdmin || (role !== null && ROLE_SCOPES[role].includes('review'));
};

async function trashedProjects({ accounts, session: { user } }: WebCall): Promise<TrashedProject[]> {
  return (await listExternalProjects(true))
    .filter(({ id, deletedAt }) => deletedAt && (user.isAdmin || accounts.roleIn(user, id)))
    .map(({ id, name, deletedAt }) => ({ id, name, deletedAt: deletedAt!, mayPurge: mayPurge(accounts, user, id) }));
}

export async function purgeFor({ accounts, session: { user } }: WebCall, projectId: string): Promise<void> {
  if (!user.isAdmin && !accounts.roleIn(user, projectId)) throw new ApiError('forbidden', 'You have no access to this project. Ask its owner for it.');
  if (!mayPurge(accounts, user, projectId)) throw new ApiError('forbidden', 'Only an owner of the project or an administrator may delete it for good.');
  await purgeProject(projectId, accounts.peopleOf(projectId));
  // If this is interrupted, the next start of the service does it.
  accounts.forgetProject(projectId);
}

export async function handleTrash(call: WebCall, res: ServerResponse): Promise<void> {
  if (call.req.method !== 'POST') return sendJson(res, { projects: await trashedProjects(call) });
  const projectId = call.body?.projectId;
  if (typeof projectId !== 'string') throw new ApiError('invalid_request', 'projectId must name a project in the trash.');
  await purgeFor(call, projectId);
  sendJson(res, { ok: true });
}

export async function handleMediaCleanup({ req, body }: WebCall, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') return sendJson(res, { files: await unusedMedia() });
  const names = body?.names;
  if (!Array.isArray(names) || !names.every((name) => typeof name === 'string')) {
    throw new ApiError('invalid_request', 'names must list the files to delete.');
  }
  sendJson(res, await deleteUnusedMedia(names));
}

/** A project that was deleted for good has no members. Those it had still learn what happened to it, for a day. */
export async function assertNotPurged(accounts: Accounts, user: WebUser, projectId: string): Promise<void> {
  if (user.isAdmin || accounts.roleIn(user, projectId) || !await hadPurgedProject(user.id, projectId)) return;
  throw new ApiError('not_found', `Project ${projectId} was deleted for good.`, { deleted: true });
}
