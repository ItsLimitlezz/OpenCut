// Everything that reaches the web listener passes here first: the address, where the request comes
// from, who sent it, and what the table in routes.ts says about it.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { USER_HEADER } from '../../shared/hosted-editor.ts';
import { externalMcpAuthorized } from '../editor-auth.ts';
import { API_PREFIX, ApiError, ERROR_STATUS } from '../headless/contract.ts';
import { toApiError } from '../headless/dispatch.ts';
import type { Accounts, RoutePolicy, WebUser } from './contract.ts';
import { layoutQuery } from './layout.ts';
import { watchAccess } from './live.ts';
import { isOwnCall } from './own-calls.ts';
import { readJsonObject, replay } from './replay.ts';

export interface GateOptions {
  /** What the address bar of the browser shows: scheme and host, without a path. */
  readonly origin: string;
  readonly accounts: Accounts;
  /** The pages that need no session. True when it answered. */
  readonly handleLogin: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  readonly sessionToken: (req: IncomingMessage) => string | undefined;
  readonly routes: readonly RoutePolicy[];
  /** The requests with a key instead of a session. True when it answered. */
  readonly answerKey: (req: IncomingMessage, res: ServerResponse, pathname: string) => Promise<boolean>;
  /** The editor's own routes. */
  readonly forward: (req: IncomingMessage, res: ServerResponse) => void;
  readonly sendEditorFile: (req: IncomingMessage, res: ServerResponse, pathname: string, user: WebUser) => Promise<boolean>;
}

const MCP_PATH = '/api/external-mcp/mcp';

/** Says who the person is or how they got here. It would confuse the editor's own checks, or reach a provider. */
const FOR_THE_GATE_ONLY = /^(?:cookie|authorization|referer|forwarded|via|cdn-loop|x-real-ip|true-client-ip|x-forwarded-.*|cf-.*)$/;

const isRead = ({ method }: IncomingMessage) => method === 'GET' || method === 'HEAD';

const listenerHost = (req: IncomingMessage) => `127.0.0.1:${req.socket.localPort}`;

/** The two calls that agents of this server make to it: to a model, and Claude Code to its tools. */
function comesFromOwnAgent(req: IncomingMessage, pathname: string): boolean {
  const proven = isOwnCall(req);
  if (req.headers.host !== listenerHost(req) || Object.keys(req.headers).some((name) => name.startsWith('x-forwarded-'))) return false;
  return pathname === MCP_PATH ? !req.headers.origin && externalMcpAuthorized(req) : proven && pathname.startsWith('/llm/');
}

/** The editor's own routes answer only to a page of this machine. Whoever gets here has passed stricter checks. */
function asLocal(req: IncomingMessage): IncomingMessage {
  const host = listenerHost(req);
  req.headers = {
    ...Object.fromEntries(Object.entries(req.headers).filter(([name]) => !FOR_THE_GATE_ONLY.test(name))),
    host,
    origin: `http://${host}`,
    'sec-fetch-site': 'same-origin',
  };
  return req;
}

/** Their answers must not stay in a cache that others share, such as the one of a CDN. */
function keepPrivate(res: ServerResponse): void {
  const { setHeader } = res;
  res.setHeader = (name, value) => (
    setHeader.call(res, name, /^cache-control$/i.test(name) && /\bpublic\b/.test(String(value)) ? 'private, no-cache' : value));
}

/** One spelling for each path, so that what the table allows is what the routes behind it see. */
function requirePlainPath(pathname: string): void {
  if (URL.parse(pathname, 'http://host')?.pathname !== pathname || /%(?:00|2e|2f|5c)/i.test(pathname)) {
    throw new ApiError('forbidden', 'This path is written in a way that this server does not accept.');
  }
}

export function createGate(options: GateOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { origin, accounts, routes } = options;
  const { host } = new URL(origin);

  function requireSamePage(req: IncomingMessage): void {
    const site = req.headers['sec-fetch-site'];
    const sameOrigin = req.headers.origin === undefined ? isRead(req) : req.headers.origin === origin;
    if (!sameOrigin || (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      throw new ApiError('forbidden', 'This request does not come from a page of this server.');
    }
  }

  async function answer(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (comesFromOwnAgent(req, pathname)) return options.forward(req, res);
    if (req.headers.host?.toLowerCase() !== host) {
      throw new ApiError('forbidden', 'This server does not answer at this address. A proxy in front of it must keep the Host header.');
    }
    requirePlainPath(pathname);
    if (await options.answerKey(req, res, pathname)) return;
    if (await options.handleLogin(req, res)) return;

    const token = options.sessionToken(req) ?? '';
    const readSession = () => {
      const session = accounts.sessionFor(token);
      if (!session) throw new ApiError('unauthenticated', 'You are not logged in. Open /login first.');
      return session;
    };
    // A link on another site may lead to the editor, but to nothing else.
    const isPage = pathname === '/' && isRead(req);
    if (!isPage) requireSamePage(req);
    let session = readSession();
    // The page of somebody who was logged in here before, still open in another window.
    const author = req.headers[USER_HEADER];
    if (author !== undefined && author !== session.user.id) {
      throw new ApiError('unauthenticated', 'Somebody else has logged in here since. Log in again.');
    }

    const policy = routes.find(({ methods, path }) => methods.includes(req.method ?? '') && path.test(pathname));
    if (!policy) {
      if (await options.sendEditorFile(req, res, pathname, session.user)) return;
      throw new ApiError('forbidden', 'The web editor has nothing at this path.');
    }
    const read = policy.json && !isRead(req) ? await readJsonObject(req) : undefined;
    if (read) session = readSession(); // Again, because it may have ended while the body was on its way.
    const call = { req, url: new URL(req.url!, origin), session, accounts, body: read?.body };
    const projectIds = await policy.authorize(call);
    watchAccess(res, accounts, token, session, projectIds);
    if (policy.handle) return policy.handle(call, res);
    keepPrivate(res);
    options.forward(asLocal(read ? replay(req, read.bytes) : req), res);
  }

  return async (req, res) => {
    // Not `req.url` later: the routes behind the gate shorten it.
    const pathname = (req.url ?? '').split('?')[0]!;
    // The editor needs the first two for threads in WebAssembly. A route may set its own Cache-Control.
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'private, no-cache');
    try {
      await answer(req, res, pathname);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      const { code, message, details } = toApiError(error, 'web request');
      if (code === 'unauthenticated' && isRead(req) && req.headers.accept?.includes('text/html')) {
        return void res.writeHead(302, { Location: `/login${layoutQuery(req)}` }).end();
      }
      req.resume();
      res.writeHead(ERROR_STATUS[code], {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(req.complete ? {} : { Connection: 'close' }),
      });
      // Each side of the editor reads the form that its own server uses.
      res.end(JSON.stringify(pathname.startsWith(`${API_PREFIX}/`)
        ? { ok: false, error: { code, message, details } }
        : { ...details, error: message, code }));
    }
  };
}
