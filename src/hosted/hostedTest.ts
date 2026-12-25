// The hosted client in Node, against the real operations over a network that fails when a verify says so.
// Import it before anything else of the app.
import { contextFor, createTestProject } from '../../server/headless/test-library';
import assert from 'node:assert/strict';
import { ApiError, type JsonObject, type Operation, type Principal } from '../../server/headless/contract';
import { createDispatcher } from '../../server/headless/dispatch';
import { appendUpload } from '../../server/headless/uploads';
import { HOSTED_META, USER_HEADER, type HostedPage } from '../../shared/hosted-editor';

const user: HostedPage['user'] = { id: 'vera', login: 'vera', name: 'Vera', isAdmin: false };
const principal: Principal = { id: `user:${user.id}`, name: user.name, scopes: ['read', 'edit', 'upload', 'export'] };

/** Addresses the page downloaded from. */
export const downloads: string[] = [];
const page = new EventTarget();
Object.assign(globalThis, {
  document: {
    querySelector: (selector: string) => (selector.includes(HOSTED_META) ? { getAttribute: () => JSON.stringify({ user }) } : null),
    createElement: () => ({ href: '', click() { downloads.push(this.href); } }),
  },
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
});

export function goTo(hash: string): void {
  Object.assign(globalThis, { location: { hash } });
  page.dispatchEvent(new Event('hashchange'));
}

export interface TestRequest {
  /** Of the operation, or 'chunk'. */
  readonly name: string;
  readonly args: JsonObject;
  /** Of a chunk. */
  readonly size: number;
  readonly offset: number;
}
type Network = (request: TestRequest, answer: () => Promise<Response>) => Promise<Response>;
const reliable: Network = (_request, answer) => answer();
let network = reliable;
/** Every request, in order. */
export const sent: TestRequest[] = [];
/** From now on requests go through `next`, and the record of them starts over. */
export function setNetwork(next: Network = reliable): void {
  network = next;
  sent.length = 0;
}
export const lost = (): never => { throw new TypeError('Failed to fetch'); };

export function serve(operations: readonly Operation[]): (name: string, args: JsonObject, caller?: Principal) => Promise<JsonObject> {
  const dispatcher = createDispatcher(operations);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input), 'http://server.invalid');
    assert(String(input).startsWith('/api/headless/v1/'), 'addresses are relative');
    assert.equal(new Headers(init.headers).get(USER_HEADER), user.id);
    const [, name = '', projectId = '', uploadId = ''] = /^\/api\/headless\/v1\/([^/]+)(?:\/([^/]+)\/([^/]+))?$/.exec(url.pathname) ?? [];
    const signal = init.signal ?? new AbortController().signal;
    const isChunk = init.method === 'PUT';
    const body = isChunk ? new Uint8Array(init.body as ArrayBuffer) : undefined;
    const offset = Number(url.searchParams.get('offset'));
    const request: TestRequest = {
      name: isChunk ? 'chunk' : name, args: isChunk ? {} : JSON.parse(String(init.body)) as JsonObject, size: body?.length ?? 0, offset,
    };
    sent.push(request);
    const answer = async () => {
      try {
        const result = body
          ? { upload: await appendUpload({ projectId, uploadId, offset, body: (async function* () { yield body; }()) }) }
          : await dispatcher.dispatch(name, request.args, contextFor(principal, signal));
        return Response.json({ ok: true, result });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        const { code, message, details } = error;
        return Response.json({ ok: false, error: { code, message, details } }, { status: 400 });
      }
    };
    signal.throwIfAborted();
    return Promise.race([
      network(request, answer),
      new Promise<never>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }),
    ]);
  };
  return (name, args, caller = principal) => dispatcher.dispatch(name, args, contextFor(caller));
}

/** A new project, open in this page. */
export async function openTestProject(): Promise<string> {
  const { id } = await createTestProject();
  goTo(`#/editor/${id}`);
  return id;
}

export async function until<T>(read: () => T | undefined | false | null | Promise<T | undefined | false | null>): Promise<T> {
  for (const began = Date.now(); Date.now() - began < 20_000;) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  throw new Error('waited too long');
}
