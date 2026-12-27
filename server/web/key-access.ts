// The one way into the web listener without a session: an agent on somebody's own computer, with a key
// that this person made in the web editor. Only the paths that an MCP client needs answer to it.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { MCP_PATH } from '../../shared/agent-keys.ts';
import { API_PREFIX, ApiError, type Principal, type Scope } from '../headless/contract.ts';
import type { HeadlessApi } from '../headless/http.ts';
import { isUsable, noteKeyUse, type WebKey, webKeyForToken } from '../headless/machine-keys.ts';
import { countFailure, keyLimits, waitFor } from './attempts.ts';
import { type Accounts, ROLE_SCOPES, type WebUser } from './contract.ts';
import { trackLive } from './live.ts';
import { MEMBER_OPERATIONS } from './member-operations.ts';
import { principalFor } from './principal.ts';

/** The tools, and the bytes of the files that the tools speak of. */
const KEY_PATHS: ReadonlyArray<{ readonly methods: readonly string[]; readonly path: RegExp }> = [
  // GET and DELETE get an answer too: clients ask with them for a stream or a session, which this server does not have.
  { methods: ['POST', 'GET', 'DELETE'], path: new RegExp(`^${MCP_PATH}$`) },
  { methods: ['PUT'], path: new RegExp(`^${API_PREFIX}/uploads/[^/]+/[^/]+$`) },
  { methods: ['GET', 'HEAD'], path: new RegExp(`^${API_PREFIX}/artifacts/[^/]+/[^/]+$`) },
];

/** Browsers send these by themselves, so a request that has one can come from a page that somebody else wrote. */
const FROM_A_BROWSER = ['cookie', 'origin', 'sec-fetch-site'];

function keyOf(req: IncomingMessage, pathname: string): string | undefined {
  const [, token] = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '') ?? [];
  if (!token || FROM_A_BROWSER.some((name) => req.headers[name] !== undefined)) return undefined;
  return KEY_PATHS.some(({ methods, path }) => methods.includes(req.method ?? '') && path.test(pathname)) ? token : undefined;
}

/** All that the account may do in any of its projects. Every call names one, and is then checked for that one. */
function scopesAnywhere(user: WebUser, accounts: Accounts): ReadonlySet<Scope> {
  const projects = [...accounts.projectsOf(user)];
  return new Set(['create', 'read', ...projects.flatMap((id) => ROLE_SCOPES[accounts.roleIn(user, id) ?? 'viewer'])]);
}

/**
 * Who a key is for the headless API: its person, with the rights that both of them have in the project.
 * Null when the account is gone, disabled or got another password. Throws when it has no access to the project.
 */
export function principalOfKey(key: WebKey, accounts: Accounts, requested?: string): Principal | null {
  const user = accounts.userOfKey(key);
  if (!user) return null;
  // A call for another project than that of the key gets its answer from the dispatcher.
  const projectId = key.projectId ?? requested;
  const person = principalFor({ id: key.id, user }, accounts, projectId);
  const allowed = user.isAdmin || projectId !== undefined ? new Set(person.scopes) : scopesAnywhere(user, accounts);
  return {
    id: key.id,
    name: `${user.name} · ${key.name}`,
    scopes: key.scopes.filter((scope) => scope !== 'operate' && allowed.has(scope)),
    ...(key.projectId !== undefined || person.projectId !== undefined ? { projectId } : {}),
    ...(person.projectIds ? { projectIds: person.projectIds } : {}),
    account: { userId: user.id, ...(user.isAdmin ? {} : { operations: MEMBER_OPERATIONS }) },
  };
}

const refused = (message: string) => new ApiError('unauthenticated', message);

export function createKeyAccess({ api, accounts }: { readonly api: HeadlessApi; readonly accounts: Accounts }) {
  /** Reads the key and the account again, every time. */
  async function identify(token: string, projectId?: string): Promise<{ readonly key: WebKey; readonly principal: Principal }> {
    const key = await webKeyForToken(token);
    if (!key) throw refused('This key is not one of this server. Make a new one in the web editor, under "Connect your own Claude Code".');
    const principal = isUsable(key) ? principalOfKey(key, accounts, projectId) : null;
    if (!principal) {
      throw refused('This key does not work any more: it was revoked or has expired, or its account was changed. Make a new one in the web editor, under "Connect your own Claude Code".');
    }
    return { key, principal };
  }

  /** Wrong ones are slowed down. A key that once was right is no guess, so it does not count against the others from the same address. */
  async function requireKey(req: IncomingMessage, res: ServerResponse, token: string): Promise<WebKey> {
    const limits = keyLimits(req, token);
    const wait = waitFor([...limits.key, ...limits.address]);
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000);
      res.setHeader('Retry-After', seconds);
      throw new ApiError('too_many_attempts', `Too many attempts with a wrong key. Try again in ${Math.ceil(seconds / 60)} minutes.`);
    }
    const known = await webKeyForToken(token);
    try {
      return (await identify(token)).key;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthenticated') {
        countFailure(known ? limits.key : [...limits.key, ...limits.address]);
        res.setHeader('WWW-Authenticate', 'Bearer');
      }
      throw error;
    }
  }

  /** True when the request came with a key and has its answer. */
  return async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> => {
    const token = keyOf(req, pathname);
    if (token === undefined) return false;
    const { userId, ...key } = await requireKey(req, res, token);
    noteKeyUse(key);
    /** What the caller could do when the request asked for it, by project. */
    const given = new Map<string | undefined, string>();
    const rightsIn = async (projectId?: string) => {
      const { principal } = await identify(token, projectId);
      // Without a project the answer is a list of tools, which may be a little old.
      return { principal, rights: projectId === undefined ? '' : principal.scopes.join() };
    };
    trackLive(res, async () => {
      try {
        for (const [projectId, before] of [[undefined, ''] as const, ...given]) {
          if ((await rightsIn(projectId)).rights !== before) return false;
        }
        return true;
      } catch (error) {
        if (error instanceof ApiError) return false;
        throw error;
      }
    });
    await api.handle(req, res, async (_req, projectId) => {
      const { principal, rights } = await rightsIn(projectId);
      if (projectId !== undefined && !given.has(projectId)) given.set(projectId, rights);
      return principal;
    }, (projectId) => accounts.grantCreated(userId, projectId));
    return true;
  };
}
