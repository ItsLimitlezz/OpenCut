// The headless API's shared vocabulary. HTTP, MCP and the CLI all expose the one
// registry in registry.ts, so every client gets the same operations and rules.

export const API_PREFIX = '/api/headless/v1';

/** Largest piece of an upload that one request may carry. */
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

/** What a machine key may do. Each operation needs one of these. */
export const SCOPES = [
  'read', // Read projects, timelines, versions, proposals, approvals, questions, jobs, agent runs; render still images; download artifacts.
  'create', // Create projects.
  'import', // Browse the approved media roots and import files from them, and from links to the internet.
  'upload', // Upload media and import it.
  'edit', // Apply edits; start and cancel jobs that edit; save, restore and delete versions.
  'propose', // Submit an edit for review without applying it.
  'review', // Approve or reject proposed edits and what an agent run asks for, paid actions included; answer its questions.
  'export', // Start and cancel exports, delete artifacts.
  'agent', // Start, continue and cancel runs of the built-in agent, which cost what its model costs.
  'operate', // Read the state and the log of the service.
] as const;
export type Scope = (typeof SCOPES)[number];

export type JsonObject = Record<string, unknown>;

/** Who is calling. Handlers trust this and never read credentials themselves. */
export interface Principal {
  /** 'operator' for the service's own token, otherwise the machine key's id. */
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly Scope[];
  /** Set when the key works on one project only. */
  readonly projectId?: string;
  /** Set instead for a person who has several projects, while a request names none of them. */
  readonly projectIds?: ReadonlySet<string>;
  /** Set for a key that somebody with an account made. Its scopes are already only those that the account has too. */
  readonly account?: {
    readonly userId: string;
    /** Set unless it is an administrator: all that the account may call. */
    readonly operations?: ReadonlySet<string>;
  };
}

/** Who did something, as records keep it. */
export type Actor = Pick<Principal, 'id' | 'name'>;
export const actorOf = ({ id, name }: Principal): Actor => ({ id, name });

/** The account behind a caller from the web editor. Undefined for the operator's token and for keys. */
export const webUserId = ({ id }: Pick<Principal, 'id'>): string | undefined => /^user:([\w-]{1,100})$/.exec(id)?.[1];

export const OPERATOR: Principal = Object.freeze({ id: 'operator', name: 'operator', scopes: SCOPES });

export interface OperationContext {
  readonly principal: Principal;
  /** Aborts when the caller disconnects. Stop waiting on it; never abandon a write halfway. */
  readonly signal: AbortSignal;
}

/** An entry of `images` in a result. MCP sends it as image content, and `occ remote` saves it as a file. */
export interface ResultImage {
  readonly frame: number;
  readonly mediaType: 'image/jpeg';
  /** Base64. */
  readonly data: string;
}

export interface Operation<Args = JsonObject> {
  readonly name: string;
  readonly description: string;
  readonly scope: Scope;
  /** A key with this scope may call it too. run() must then check what exactly the key may do. */
  readonly otherScope?: Scope;
  /**
   * project: takes a projectId, which the dispatcher checks before run().
   * library: refused to keys that are limited to one project.
   * open: run() must apply principal.projectId itself.
   */
  readonly access: 'project' | 'library' | 'open';
  /** Set for what only the web editor calls. Keys, the operator's token and MCP clients neither see nor reach it. */
  readonly audience?: 'editor';
  /** Largest request body, if it may be larger than others because it holds a whole project. */
  readonly maxBodyBytes?: number;
  /** False for operations that only read. */
  readonly mutates: boolean;
  /** JSON Schema of the arguments; must be a closed object. */
  readonly inputSchema: JsonObject;
  run(args: Args, context: OperationContext): Promise<JsonObject>;
}

/** Declares an operation whose arguments the dispatcher has already validated. */
export function defineOperation<Args>(operation: Operation<Args>): Operation {
  return operation as unknown as Operation;
}

export const ERROR_STATUS = {
  invalid_request: 400,
  unauthenticated: 401,
  forbidden: 403,
  wrong_password: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  project_busy: 409,
  stale_revision: 409,
  writer_active: 409,
  writer_lost: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  checksum_mismatch: 422,
  too_many_attempts: 429,
  edit_rejected: 422,
  export_rejected: 422,
  transcription_rejected: 422,
  import_failed: 422,
  internal: 500,
  unavailable: 503,
  storage_full: 507,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;

/** A failure the client may see: the message and details leave the machine. */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly details?: JsonObject;

  constructor(code: ErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.details = details;
  }
}

export function serviceStopping(): ApiError {
  return new ApiError('unavailable', 'The service is stopping. Try again once it is back.');
}

export function staleRevision(expectedRevision: string, currentRevision: string): ApiError {
  return new ApiError(
    'stale_revision',
    'The project changed since that revision. Read it again and redo the edit.',
    { expectedRevision, currentRevision },
  );
}

export function writerLost(): ApiError {
  return new ApiError('writer_lost', 'This window no longer has the right to save this project. Ask for it again with claim_writer.');
}
