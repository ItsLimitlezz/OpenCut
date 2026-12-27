// /api/project-store for people who log in: what belongs to a project or a person but is not the document.
// Documents, versions and the list of projects change through the headless API only. What two people with
// the same project open would overwrite for each other is kept for each of them, or put together here.
import type { ServerResponse } from 'node:http';
import type { ProjectStoreRequest, ProjectStoreResponse } from '../../shared/project-store-transport.ts';
import { isProjectStoreRequest, projectIdFromProjectStoreKey } from '../../shared/project-store-validation.ts';
import { purgeRunRecoveryForProject, purgeRunRecoveryOtherGenerations } from '../agent-runs/run-recovery-runtime.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { ApiError, type Scope } from '../headless/contract.ts';
import { AgentSessionClearBlockedError } from '../plugins/project-store-agent-session.ts';
import { getStoredEntry, getStoredKeys, withAtomicProjectStore } from '../plugins/project-store.ts';
import { sendProjectStoreJson } from '../project-store-http-routes.ts';
import { executeProjectStoreRequest } from '../project-store-transport.ts';
import { hybridSearch } from '../storage/hybrid-search.ts';
import { searchContent } from '../storage/fulltext-search.ts';
import { ROLE_SCOPES, type WebCall, type WebUser } from './contract.ts';

const PREFIX = '/api/project-store';
const NOT_FOUND = { found: false } as const;

const POST_OPERATIONS: Readonly<Record<string, ProjectStoreRequest['operation']>> = {
  '/agent-runtime/write': 'agent-runtime-write',
  '/agent-runtime/lease': 'agent-run-lease',
  '/agent-session/rotate': 'agent-session-rotate',
  '/project/purge': 'purge-project',
  '/semantic-vectors/upsert': 'semantic-vectors-upsert',
  '/semantic-vectors/search': 'semantic-vectors-search',
  '/semantic-vectors/prune': 'semantic-vectors-prune',
  '/semantic-vectors/clear': 'semantic-vectors-clear',
};

function requestOf({ req, url, body = {} }: WebCall, path: string): ProjectStoreRequest | undefined {
  const key = url.searchParams.get('key');
  const operation = POST_OPERATIONS[path];
  const request = req.method === 'POST' && operation ? { ...body, operation }
    : path !== '/entry' ? undefined
      : req.method === 'GET' ? { operation: 'entry', key }
        : req.method === 'PUT' ? { ...body, operation: 'set' }
          : req.method === 'DELETE' ? { operation: 'delete', key } : undefined;
  if (!request) return undefined;
  if (!isProjectStoreRequest(request)) throw new ApiError('invalid_request', 'This is not a valid request to the project store.');
  return request;
}

function requireAdmin({ session }: WebCall): void {
  if (!session.user.isAdmin) throw new ApiError('forbidden', 'Only an administrator of this server may use the agent.');
}

/** Without a scope, any role will do. */
function requireProject({ accounts, session }: WebCall, projectId: string, scope: Scope = 'read'): void {
  const role = accounts.roleIn(session.user, projectId);
  if (!role) throw new ApiError('forbidden', 'You have no access to this project. Ask its owner for it.');
  if (!ROLE_SCOPES[role].includes(scope)) throw new ApiError('forbidden', 'Your role in this project does not allow this.');
}

/** For writes: something stored for a project that is gone would stay forever. */
async function requireExisting(call: WebCall, projectId: string, scope: Scope): Promise<{ readonly isTrashed: boolean }> {
  requireProject(call, projectId, scope);
  const project = (await listExternalProjects(true)).find(({ id }) => id === projectId);
  if (!project) throw new ApiError('not_found', `No project ${projectId}.`);
  return { isTrashed: project.deletedAt !== undefined };
}

type Kind =
  /** One value for each person: a window writes it whole, from what it has in memory. */
  | 'own'
  /** A list of things with ids that several people add to. */
  | 'list'
  /** The agent, which only admins may use. */
  | 'agent'
  | 'shared'
  /** Written elsewhere: by the headless API or by the server itself. */
  | 'read-only'
  | 'closed';

const KINDS: ReadonlyArray<readonly [RegExp, Kind]> = [
  [/^(?:chat|proposal|creative-mode|agent-session-chat|agent-session-proposal):/, 'own'],
  [/^(?:jobs|review):/, 'list'],
  [/^(?:agent-runtime|agent-session-runtime|agent-artifact|agent-session-artifact):/, 'agent'],
  [/^(?:thumb|upload-finalize):/, 'shared'],
  [/^(?:project|versions|agent-session-generation):/, 'read-only'],
  // Any other key of a project, also one that somebody adds later.
  [/^/, 'closed'],
];
const kindOf = (key: string): Kind => KINDS.find(([pattern]) => pattern.test(key))![1];

/** The session is not part of it: when somebody starts a new one for the agent, others keep their chat. */
const ownKey = (user: WebUser, projectId: string, key: string) => (
  `web-own:${projectId}:${user.id}:${key.split(':', 1)[0]!.replace('agent-session-', '')}`);

async function readOwn({ user, projectId, key }: { user: WebUser; projectId: string; key: string }): Promise<ProjectStoreResponse> {
  let entry = await getStoredEntry(ownKey(user, projectId, key));
  // What the operator wrote on the machine itself, before the project was opened in a browser.
  if (!entry.found && user.isAdmin) entry = await getStoredEntry(key);
  if (!entry.found || entry.value === null) return NOT_FOUND;
  const generation = /^agent-session-\w+:[^:]+:(.+)$/.exec(key)?.[1];
  return { found: true, value: generation ? { ...entry.value as object, sessionGeneration: generation } : entry.value };
}

/** Of what belongs to a person and to no project, such as their product library. */
const personPrefix = (user: WebUser) => `web-user:${user.id}:`;

type Entry = Readonly<Record<string, unknown>>;
/** One from another version may have none of these, and is then only the same as an equal one. */
const entryId = (entry: Entry) => String(entry.id ?? entry.operationId ?? entry.jobId ?? JSON.stringify(entry));
const byId = (value: unknown) => new Map((Array.isArray(value) ? value as Entry[] : []).map((entry) => [entryId(Object(entry)), entry]));

/**
 * Applies only what a window changed since it had `known`: others, or the same person in another window, may
 * have added, changed or removed entries since.
 */
async function writeList(key: string, value: unknown, known: unknown): Promise<void> {
  if (!Array.isArray(value)) throw new ApiError('invalid_request', `${key} holds a list.`);
  const base = new Map([...byId(known)].map(([id, entry]) => [id, JSON.stringify(entry)]));
  await withAtomicProjectStore((store) => {
    const stored = byId(store.readEntry(key).value);
    const written = byId(value);
    const merged = [...written].flatMap(([id, entry]) => {
      if (base.get(id) !== JSON.stringify(entry)) return [entry];
      const current = stored.get(id);
      return current ? [current] : []; // Unchanged here and gone there: somebody removed it.
    });
    store.writeEntry(key, [...merged, ...[...stored].filter(([id]) => !written.has(id) && !base.has(id)).map(([, entry]) => entry)]);
  });
}

async function handleEntry(
  call: WebCall,
  request: Extract<ProjectStoreRequest, { operation: 'entry' | 'set' | 'delete' }>,
): Promise<ProjectStoreResponse> {
  const { user } = call.session;
  const { key, operation } = request;
  const isRead = operation === 'entry';
  if (key === 'projects') {
    if (!isRead) throw new ApiError('forbidden', 'The list of projects changes with the operations of the editor, such as update_project.');
    const { found, value } = await getStoredEntry(key);
    if (user.isAdmin || !Array.isArray(value)) return { found, value };
    const mine = call.accounts.projectsOf(user);
    return { found, value: value.filter((project) => mine.has(project?.id)) };
  }
  const projectId = projectIdFromProjectStoreKey(key);
  if (projectId === undefined) {
    const own = { ...request, key: `${personPrefix(user)}${key}` };
    if (!isProjectStoreRequest(own)) throw new ApiError('invalid_request', 'This key is too long.');
    return executeProjectStoreRequest(own);
  }
  const kind = kindOf(key);
  if (kind === 'closed' || (kind === 'read-only' && !isRead)) {
    throw new ApiError('forbidden', 'Only the server itself changes this. A project is saved with save_project.');
  }
  if (isRead) requireProject(call, projectId);
  else await requireExisting(call, projectId, 'edit');
  if (kind === 'agent' && !user.isAdmin) {
    if (isRead) return NOT_FOUND;
    requireAdmin(call);
  }
  if (kind === 'own') {
    if (isRead) return readOwn({ user, projectId, key });
    // Not deleted: what the operator has under the same name would come back.
    return executeProjectStoreRequest({ operation: 'set', key: ownKey(user, projectId, key), value: operation === 'set' ? request.value : null });
  }
  if (kind !== 'list') return executeProjectStoreRequest(request);
  if (isRead) return getStoredEntry(key);
  if (operation === 'delete') throw new ApiError('forbidden', 'Others have entries in this list. Save it without your own instead.');
  await writeList(key, request.value, request.base);
  return { ok: true };
}

/** Starts a new session of the agent. */
async function rotate(call: WebCall, request: Extract<ProjectStoreRequest, { operation: 'agent-session-rotate' }>): Promise<unknown> {
  const { projectId } = request;
  requireAdmin(call);
  await requireExisting(call, projectId, 'edit');
  const result = await executeProjectStoreRequest(request) as { readonly value?: { readonly generation?: unknown } };
  if (typeof result.value?.generation === 'string') purgeRunRecoveryOtherGenerations(projectId, result.value.generation);
  for (const kind of ['chat', 'proposal']) {
    await executeProjectStoreRequest({ operation: 'set', key: ownKey(call.session.user, projectId, `${kind}:`), value: null });
  }
  return result;
}

async function purge(call: WebCall, projectId: string): Promise<unknown> {
  const { isTrashed } = await requireExisting(call, projectId, 'review');
  // Somebody may be working in it: from the trash it is gone for them first.
  if (!isTrashed) throw new ApiError('conflict', 'Move the project to the trash before you delete it for good.');
  purgeRunRecoveryForProject(projectId);
  const result = await executeProjectStoreRequest({ operation: 'purge-project', projectId });
  call.accounts.forgetProject(projectId);
  return result;
}

/** The index of the text has everybody's projects, and the chats that the operator had on the machine itself. */
function search(call: WebCall, path: string): unknown {
  const { url, body = {}, session: { user } } = call;
  const isHybrid = path === '/hybrid-search';
  const query = String((isHybrid ? body.query : url.searchParams.get('q')) ?? '').trim();
  const project = (isHybrid ? body.projectId : url.searchParams.get('project')) || undefined;
  const limit = Number((isHybrid ? body.limit : url.searchParams.get('limit')) ?? 20);
  if (!query) throw new ApiError('invalid_request', 'Say what to search for.');
  if (typeof project === 'string') requireProject(call, project);
  else if (project !== undefined || !user.isAdmin) throw new ApiError('invalid_request', 'Name the project to search in.');
  const vector = Array.isArray(body.queryVector) ? body.queryVector.filter((value): value is number => typeof value === 'number') : undefined;
  const hits = isHybrid
    ? hybridSearch(query, vector, { projectId: project, limit })
    : searchContent(query, { projectId: project, limit });
  return { hits: user.isAdmin ? hits : hits.filter(({ kind }) => kind !== 'chat') };
}

async function answer(call: WebCall): Promise<unknown> {
  const path = call.url.pathname.slice(PREFIX.length);
  const { method } = call.req;
  if ((method === 'GET' && path === '/search') || (method === 'POST' && path === '/hybrid-search')) return search(call, path);
  if (method === 'GET' && path === '/keys') {
    const prefix = personPrefix(call.session.user);
    return { keys: (await getStoredKeys(prefix)).map((key) => key.slice(prefix.length)) };
  }
  const request = requestOf(call, path);
  switch (request?.operation) {
    case 'entry':
    case 'set':
    case 'delete':
      return handleEntry(call, request);
    case 'agent-session-rotate':
      return rotate(call, request);
    case 'purge-project':
      return purge(call, request.projectId);
    case 'agent-runtime-write':
    case 'agent-run-lease':
      requireAdmin(call);
      await requireExisting(call, projectIdFromProjectStoreKey(request.key)!, 'edit');
      return executeProjectStoreRequest(request);
    case 'semantic-vectors-search':
    case 'semantic-vectors-upsert':
    case 'semantic-vectors-prune':
    case 'semantic-vectors-clear': {
      if (request.operation === 'semantic-vectors-search') requireProject(call, request.scopeId);
      else await requireExisting(call, request.scopeId, 'edit');
      // The editor expects these without the envelope that the desktop app has around them.
      return (await executeProjectStoreRequest(request) as { readonly semanticVectors: unknown }).semanticVectors;
    }
    default:
      throw new ApiError('forbidden', 'The web editor reads single entries only, and saves a project with save_project.');
  }
}

export async function handleWebProjectStore(call: WebCall, res: ServerResponse): Promise<void> {
  let result: unknown;
  try {
    result = await answer(call);
  } catch (error) {
    if (!(error instanceof AgentSessionClearBlockedError)) throw error;
    return sendProjectStoreJson(res, 409, { error: error.message, code: error.code, run: error.run });
  }
  sendProjectStoreJson(res, 200, result);
}
