// The one gate every client passes: scope, arguments and project access are
// checked here, before an operation runs, so no transport can skip a rule.
import { randomUUID } from 'node:crypto';
import { listExternalProjects, purgedProjectIds } from '../external-agent/projects.ts';
import { getStoredEntry } from '../plugins/project-store.ts';
import { SQLITE_BUSY } from '../storage/sqlite-store.ts';
import {
  ApiError,
  type JsonObject,
  type Operation,
  type OperationContext,
  type Principal,
  type Scope,
  webUserId,
} from './contract.ts';
import { argumentValidator } from './schema.ts';

export interface Dispatcher {
  /** What this caller may use, for discovery and MCP tool lists. Without the operations that only the web editor uses. */
  visibleTo(principal: Principal): readonly Operation[];
  dispatch(name: string, args: unknown, context: OperationContext): Promise<JsonObject>;
  /** The same checks for the two routes that carry file bytes instead of JSON. */
  authorize(principal: Principal, scope: Scope, projectId: string): Promise<void>;
}

/** True for a listed project that is not in the trash. */
export async function projectExists(projectId: string): Promise<boolean> {
  const { value } = await getStoredEntry('projects');
  return Array.isArray(value) && value.some((project) => (
    project !== null && typeof project === 'object' && project.id === projectId && !project.deletedAt
  ));
}

const wasDeleted = async (projectId: string): Promise<boolean> => (
  (await listExternalProjects(true)).some(({ id }) => id === projectId) || (await purgedProjectIds()).includes(projectId));

const scopesOf = ({ scope, otherScope }: Operation): readonly Scope[] => (otherScope ? [scope, otherScope] : [scope]);

const isForAccount = ({ name }: Operation, { account }: Principal) => account?.operations?.has(name) !== false;

function mayUse(operation: Operation, principal: Principal): boolean {
  return scopesOf(operation).some((scope) => principal.scopes.includes(scope))
    && !(operation.access === 'library' && principal.projectId !== undefined)
    && isForAccount(operation, principal);
}

const SQLITE_FULL = 13;

const FAILURES = {
  project_busy: 'Another program keeps writing to the library. Try again shortly.',
  storage_full: 'The server ran out of disk space. Try again once it has more.',
  internal: 'The service failed to complete this. Its log has the details.',
};

/** Whether the database or the disk caused this failure, also through the errors around it. */
export function storageFailure(error: unknown): 'project_busy' | 'storage_full' | undefined {
  const { code, errcode, cause } = Object(error) as { code?: unknown; errcode?: unknown; cause?: unknown };
  if (errcode === SQLITE_BUSY) return 'project_busy';
  if (code === 'ENOSPC' || errcode === SQLITE_FULL) return 'storage_full';
  return cause === undefined ? undefined : storageFailure(cause);
}

/** Keep internal messages, which can carry paths, out of the reply but in the log. */
export function toApiError(error: unknown, during: string): ApiError {
  if (error instanceof ApiError) return error;
  const errorId = randomUUID();
  console.error(`[headless] ${during} failed (${errorId}):`, error);
  const code = storageFailure(error) ?? 'internal';
  return new ApiError(code, FAILURES[code], { errorId });
}

export function createDispatcher(operations: readonly Operation[]): Dispatcher {
  const entries = new Map(operations.map((operation) => (
    [operation.name, { operation, validate: argumentValidator(operation) }] as const
  )));
  if (entries.size !== operations.length) throw new Error('duplicate headless operation name');

  function requireScope(principal: Principal, scopes: readonly Scope[], what: string): void {
    if (!scopes.some((scope) => principal.scopes.includes(scope))) {
      throw new ApiError('forbidden', principal.account
        ? `${what} needs the right "${scopes.join('" or "')}". Either this key was made without it, or the person it belongs to does not have it in this project.`
        : `${what} needs a key with the "${scopes.join('" or "')}" scope.`);
    }
  }

  async function authorizeProject(projectId: string, principal: Principal): Promise<void> {
    // Answer before looking it up: a limited key must not learn which projects exist.
    if ((principal.projectId !== undefined && principal.projectId !== projectId) || principal.projectIds?.has(projectId) === false) {
      throw new ApiError('forbidden', 'This key is limited to another project.');
    }
    // The caller may have it open, and has to hear that it was deleted. Also from the trash it can come back.
    if (!await projectExists(projectId)) throw new ApiError('not_found', `No project ${projectId}.`, await wasDeleted(projectId) ? { deleted: true } : undefined);
  }

  return {
    visibleTo: (principal) => operations.filter((operation) => !operation.audience && mayUse(operation, principal)),
    async dispatch(name, args, context) {
      const entry = entries.get(name);
      if (!entry || (entry.operation.audience && !webUserId(context.principal))) throw new ApiError('not_found', `Unknown operation "${name}".`);
      const { operation, validate } = entry;
      const { principal } = context;
      if (!isForAccount(operation, principal)) {
        throw new ApiError('forbidden', `${name} uses what belongs to this server: its paid services, its folders or its log. Only an administrator of the server may use that, so this key cannot. Tell your user, and go on without it.`);
      }
      requireScope(principal, scopesOf(operation), name);
      if (!mayUse(operation, principal)) {
        throw new ApiError('forbidden', `${name} is not available to a key limited to one project.`);
      }
      const valid = validate(args);
      try {
        if (operation.access === 'project') await authorizeProject(String(valid.projectId), principal);
        return await operation.run(valid, context);
      } catch (error) {
        throw toApiError(error, name);
      }
    },
    async authorize(principal, scope, projectId) {
      requireScope(principal, [scope], 'This');
      await authorizeProject(projectId, principal);
    },
  };
}
