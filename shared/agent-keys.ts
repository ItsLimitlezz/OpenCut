// Between the web editor and server/web/agent-keys.ts: the keys with which somebody's own agent, such as
// Claude Code on their computer, works in their projects.

/** For everybody with an account: GET answers AgentKeys, POST takes an AgentKeyChange. */
export const AGENT_KEYS_PATH = '/api/agent-keys';
/** Where an agent connects. */
export const MCP_PATH = '/api/headless/v1/mcp';

/** What a key may be made for. The others are for the operator only. */
export const AGENT_KEY_SCOPES = ['read', 'propose', 'edit', 'upload', 'export', 'create', 'review', 'import', 'agent'] as const;
export type AgentKeyScope = (typeof AGENT_KEY_SCOPES)[number];
/** They reach the paid services or the folders of the server. */
export const ADMIN_KEY_SCOPES: readonly AgentKeyScope[] = ['import', 'agent'];
export const DEFAULT_KEY_SCOPES: readonly AgentKeyScope[] = ['read', 'propose'];

/** For how many days a key works. There is none that never ends. */
export const KEY_DAYS = [7, 30, 90, 365] as const;
export const DEFAULT_KEY_DAYS = 90;
/** Of one person, without those that were revoked or have expired. */
export const MAX_KEYS = 10;

export interface AgentKey {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly AgentKeyScope[];
  /** Null for all projects of the person, also those that come later. The name is missing when the project is gone. */
  readonly project: { readonly id: string; readonly name?: string } | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly lastUsedAt?: number;
  /** Null when the account is gone. */
  readonly owner: { readonly name: string; readonly login: string } | null;
  readonly isOwn: boolean;
  /** Why it does not work although nobody revoked it: its account is disabled or got another password. */
  readonly isBlocked: boolean;
}

export interface AgentKeys {
  /** An administrator gets those of everybody. None has its secret. */
  readonly keys: readonly AgentKey[];
  /** What a new key can be limited to. */
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string; readonly role: 'owner' | 'editor' | 'viewer' }>;
  readonly isAdmin: boolean;
}

export type AgentKeyChange =
  | {
    readonly action: 'create';
    readonly name: string;
    readonly scopes: readonly AgentKeyScope[];
    readonly projectId?: string;
    readonly days: number;
    /** Of the account, once more: a program in a project runs in the browser as whoever opened it. */
    readonly password: string;
  }
  | { readonly action: 'revoke'; readonly id: string };

/** The token is shown once. The server keeps only a digest of it. */
export interface CreatedAgentKey {
  readonly key: AgentKey;
  readonly token: string;
}
