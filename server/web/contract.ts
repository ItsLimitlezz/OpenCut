// What the parts of the web editor share: who is logged in, what they may do, and how a route says so.
// The web listener is a second address of "occ serve". It serves the editor and its data to people with
// an account; the first address stays for the operator's token and machine keys.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JsonObject, Principal, Scope } from '../headless/contract.ts';

/** What a member may do in one project. */
export type ProjectRole = 'owner' | 'editor' | 'viewer';

export const ROLE_SCOPES: Readonly<Record<ProjectRole, readonly Scope[]>> = {
  viewer: ['read'],
  editor: ['read', 'upload', 'edit', 'propose', 'export'],
  owner: ['read', 'upload', 'edit', 'propose', 'export', 'review'],
};

export interface WebUser {
  readonly id: string;
  readonly login: string;
  readonly name: string;
  /**
   * Runs this server together with the operator: sees every project and may use what spends money,
   * such as the agent and generation. Everybody else works in the projects they were given.
   */
  readonly isAdmin: boolean;
}

export interface WebSession {
  readonly id: string;
  readonly user: WebUser;
}

/** Every call reads the database, so that a revoked session or role ends at once, also from another process. */
export interface Accounts {
  sessionFor(token: string): WebSession | null;
  roleIn(user: WebUser, projectId: string): ProjectRole | null;
  /** The projects a member was given. An admin has them all, which this does not list. */
  projectsOf(user: WebUser): ReadonlySet<string>;
  /** The ids of the people who were given this project. */
  peopleOf(projectId: string): readonly string[];
  /** Whoever creates a project owns it. */
  grantCreated(userId: string, projectId: string): void;
  /** A digest of the stored password if this is the right one, or null. A key of the account keeps it. */
  checkPassword(user: WebUser, password: string): Promise<string | null>;
  /** Whom a key acts for. Null when the account is gone or disabled, or has another password since the key was made. */
  userOfKey(key: { readonly userId: string; readonly passwordSha256: string }): WebUser | null;
  /** Also of a disabled account. */
  personOf(userId: string): Pick<WebUser, 'login' | 'name'> | null;
  /** With the project, its grants go. */
  forgetProject(projectId: string): void;
  close(): void;
}

/** One request of somebody who is logged in, before any handler has seen it. */
export interface WebCall {
  readonly req: IncomingMessage;
  readonly url: URL;
  readonly session: WebSession;
  readonly accounts: Accounts;
  /** Only when the policy says json. */
  readonly body?: JsonObject;
}

/** Without an entry in the table of server/web/routes.ts a path answers 403, so a new route is closed until somebody decides. */
export interface RoutePolicy {
  readonly methods: readonly string[];
  readonly path: RegExp;
  /** The body is read, checked and replayed. Others stream. */
  readonly json?: boolean;
  /**
   * Throws an ApiError when the call is not allowed. Returns the projects that the answer depends on:
   * the connection closes when the caller loses one of them.
   */
  authorize(call: WebCall): readonly string[] | Promise<readonly string[]>;
  /** Without it the request goes to the editor's own routes, as if it came from this machine. */
  handle?(call: WebCall, res: ServerResponse): Promise<void>;
}

/** The caller as the headless API knows them: limited to one project, or an admin in all of them. */
export type WebPrincipal = (session: WebSession, projectId?: string) => Principal;
