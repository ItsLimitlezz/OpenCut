// Calls the operations of the server this page came from (server/headless/registry.ts).
import {
  USER_HEADER, type EditorOperations,
} from '../../shared/hosted-editor';
import { hostedPage } from './hostedMode';

export const HEADLESS_API = '/api/headless/v1';

/** The server answers 401 with `unauthenticated` after a logout, 403 with `forbidden` when the role does not allow it. */
export class OperationError extends Error {
  /** The code of the server's answer, or `offline` when there was none. */
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'OperationError';
    this.code = code;
    this.details = details;
  }
}

export interface CallOperation {
  <Name extends keyof EditorOperations>(
    name: Name, args: EditorOperations[Name][0], signal?: AbortSignal,
  ): Promise<EditorOperations[Name][1]>;
  <Result>(name: string, args: object, signal?: AbortSignal): Promise<Result>;
}

/** Every request of a hosted page says for whom the page was made. */
export function hostedHeaders(): Record<string, string> {
  const page = hostedPage();
  return page ? { [USER_HEADER]: page.user.id } : {};
}

interface Reply {
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string; readonly details?: Record<string, unknown> };
}

async function request(name: string, args: object, init: RequestInit): Promise<unknown> {
  let response: Response;
  let reply: Reply | null;
  try {
    response = await fetch(`${HEADLESS_API}/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...hostedHeaders() },
      body: JSON.stringify(args),
      cache: 'no-store',
      ...init,
    });
    // Not every answer comes from the server: a proxy sends pages of its own while the server is away.
    reply = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    }) as Reply | null;
  } catch (error) {
    init.signal?.throwIfAborted();
    throw new OperationError('offline', error instanceof Error ? error.message : String(error));
  }
  if (response.ok && reply?.ok) return reply.result;
  const { code, message, details } = reply?.error ?? {};
  if (code) throw new OperationError(code, message ?? code, details);
  if (response.status === 401) throw new OperationError('unauthenticated', 'Log in again.');
  throw new OperationError('offline', `The server did not answer (${response.status}).`);
}

export const callOperation = ((name: string, args: object, signal?: AbortSignal) => (
  request(name, args, { signal })
)) as CallOperation;

/** For the moment a page closes. Nobody waits for the answer, and the arguments must be small. */
export const callOnLeave = ((name: string, args: object) => {
  void request(name, args, { keepalive: true }).catch(() => undefined);
}) as <Name extends keyof EditorOperations>(name: Name, args: EditorOperations[Name][0]) => void;

/** A route of the server that is no operation, such as the update of the server. With `body` it is a POST. */
export async function callRoute<Result extends object>(path: string, { body, signal }: { readonly body?: object; readonly signal?: AbortSignal } = {}): Promise<Result> {
  const response = await fetch(path, {
    headers: { ...hostedHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    cache: 'no-store',
    signal,
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  }).catch((error: unknown) => { throw new OperationError('offline', String(error)); });
  const reply = await response.json().catch(() => null) as (Result & { code?: string; error?: string }) | null;
  if (response.ok && reply) return reply;
  throw new OperationError(reply?.code ?? 'offline', reply?.error ?? `The server did not answer (${response.status}).`, { ...reply });
}
