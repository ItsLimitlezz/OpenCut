// Who may read which media. All files lie in one folder, so the names a project uses decide: a member
// reads what one of their projects uses or received, and no document may name anything else. Otherwise
// writing down the name of a stranger's file would be enough to get it.
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { listExternalProjects } from '../external-agent/projects.ts';
import { ApiError } from '../headless/contract.ts';
import { withLock } from '../headless/lock.ts';
import { purgedMediaOf } from '../headless/purged-media.ts';
import { recordStore, type StoredRecord } from '../headless/records.ts';
import { textsThatOpen } from '../headless/source-guard.ts';
import { isSafeUploadName } from '../media-dir.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { type Accounts, ROLE_SCOPES, type WebUser } from './contract.ts';

/** A file that a project received and may not use yet. */
interface ReceivedMedia extends StoredRecord {
  readonly name: string;
}

const RENEW_AFTER_MS = 60 * 60 * 1000;

const received = recordStore<ReceivedMedia>('web-media', (value) => (
  typeof value.name === 'string' && isSafeUploadName(value.name) ? value as unknown as ReceivedMedia : null
));

/** What an address leads to in the folder of the uploads, in every way a browser would read it. Below a subfolder is no upload. */
function nameAt(address: string): string | null {
  if (!/uploads|%/i.test(address.replace(/[\t\n\r]/g, ''))) return null;
  let path: string;
  try {
    path = new URL(address.trim(), 'http://editor').pathname;
  } catch {
    return null;
  }
  path = path.replace(/(?:%[\da-f]{2})+/gi, (bytes) => {
    try {
      return decodeURIComponent(bytes);
    } catch {
      return bytes;
    }
  });
  return /^\/media\/uploads\/(.+)$/s.exec(posix.normalize(path))?.[1] ?? null;
}

/** The uploads that a document could open. A text that is only shown to people does not count. */
export function mediaIn(doc: unknown): Set<string> {
  const names = new Set<string>();
  for (const { text, isCode } of textsThatOpen(Object(doc) as object)) {
    // On its own an address may have spaces and quotes. Inside other text they end it.
    const whole = isCode ? null : nameAt(text);
    for (const name of whole === null || whole.includes('/') ? text.split(/["'`\s()<>,;{}]+/).map(nameAt) : [whole]) {
      if (name !== null) names.add(name);
    }
  }
  return names;
}

interface KnownMedia {
  /** Only grows: undoing a change may bring back what a project used before. */
  readonly names: Set<string>;
  /** When the project last changed before its versions were read. */
  versionsAt?: number;
}
const known = new Map<string, Promise<KnownMedia>>();

function knownMedia(projectId: string): Promise<KnownMedia> {
  let media = known.get(projectId);
  if (!media) {
    media = received.list(projectId).then((records) => ({ names: new Set(records.map(({ name }) => name)) }));
    known.set(projectId, media);
    media.catch(() => known.delete(projectId));
  }
  return media;
}

async function learn(projectId: string, kind: 'project' | 'versions'): Promise<KnownMedia> {
  const media = await knownMedia(projectId);
  const { value } = await getStoredEntry(`${kind}:${projectId}`);
  for (const name of mediaIn(value)) media.names.add(name);
  return media;
}

/** All versions together can be large, and each change of the project makes at most one. */
async function learnVersions(projectId: string): Promise<KnownMedia> {
  const media = await knownMedia(projectId);
  const changedAt = (await listExternalProjects(true)).find(({ id }) => id === projectId)?.updatedAt;
  if (changedAt === undefined || changedAt === media.versionsAt) return media;
  await learn(projectId, 'versions');
  media.versionsAt = changedAt;
  return media;
}

/** For each of these names that one of the projects has, the first such project. */
export async function findMedia(names: Iterable<string>, projectIds: Iterable<string>): Promise<Map<string, string>> {
  const projects = [...projectIds];
  const missing = new Set(names);
  const found = new Map<string, string>();
  // The documents are read only for what is not known yet, which for a member is next to nothing.
  for (const read of [knownMedia, (id: string) => learn(id, 'project'), learnVersions]) {
    for (const projectId of projects) {
      if (!missing.size) return found;
      const media = await read(projectId);
      for (const name of missing) {
        if (!media.names.has(name)) continue;
        found.set(name, projectId);
        missing.delete(name);
      }
    }
  }
  return found;
}

/** Remember that a project received this file, so that its members can use it before the document does. */
export async function recordMedia(projectId: string, name: string): Promise<void> {
  if (!isSafeUploadName(name)) throw new Error(`not the name of an upload: ${name}`);
  await withLock(`web-media:${projectId}`, async () => {
    const { names } = await knownMedia(projectId);
    // What is made again from the same file has its old name. Then it waits for its place in the project once more, and
    // the clean-up of unused media goes by this time.
    const before = names.has(name) ? (await received.list(projectId)).find((record) => record.name === name) : undefined;
    if (before && before.createdAt > Date.now() - RENEW_AFTER_MS) return;
    await received.write({ id: before?.id ?? randomUUID(), projectId, createdAt: Date.now(), name });
    names.add(name);
  });
}

/** The project through which this person reads a file, or null. An admin needs none. */
export async function projectWithMedia(
  accounts: Accounts,
  user: WebUser,
  name: string,
  scope: 'read' | 'upload' = 'read',
): Promise<string | null> {
  const projects = [...accounts.projectsOf(user)].filter((id) => {
    const role = accounts.roleIn(user, id);
    return role !== null && ROLE_SCOPES[role].includes(scope);
  });
  return (await findMedia([name], projects)).get(name) ?? null;
}

/**
 * Refuse a document that names media its writer cannot read. The answer is the same whether such a
 * file exists or not.
 */
export async function assertReadableMedia(accounts: Accounts, user: WebUser, doc: unknown): Promise<void> {
  if (user.isAdmin) return;
  const names = mediaIn(doc);
  const readable = await findMedia(names, accounts.projectsOf(user));
  let others = [...names].filter((name) => !readable.has(name));
  if (others.length) {
    // A copy of a project that was deleted while they had it open.
    const purged = await purgedMediaOf(user.id);
    others = others.filter((name) => !purged.has(name));
  }
  if (!others.length) return;
  throw new ApiError(
    'forbidden',
    `The project uses media that none of your projects has: ${others.slice(0, 3).join(', ')}${others.length > 3 ? ` and ${others.length - 3} more` : ''}. Upload these files to it first.`,
    { media: others.slice(0, 50) },
  );
}
