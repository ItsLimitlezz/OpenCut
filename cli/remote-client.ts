// HTTP client for a headless service. Only Node built-ins: `occ remote` runs on
// machines that have no library, and starts without loading the editor.
// Not fetch(): it gives up after five minutes without response headers, and an
// import or a long edit may take longer.
import { readFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { API_PREFIX, type JsonObject } from '../server/headless/contract.ts';
import { isLoopbackAddress } from '../server/loopback-address.ts';
import { mcpTokenPath } from '../server/mcp-token.ts';
import { flagText, type CommandLine } from './args.ts';
import {
  CliError,
  EXIT_CONFLICT,
  EXIT_DENIED,
  EXIT_FAILURE,
  EXIT_UNREACHABLE,
  EXIT_USAGE,
  failure,
  UsageError,
} from './errors.ts';
import { loadServiceToken } from './service-token.ts';

interface RemoteTarget {
  readonly origin: string;
  readonly token: string;
  /** The limit for each request that sets none itself. */
  readonly timeoutMs?: number;
}

/**
 * Failures are CliErrors with the documented exit code and a report. Without an
 * answer from the service the exit code is EXIT_UNREACHABLE and `report.code` is
 * one of these:
 *   unreachable       never connected, so nothing was sent
 *   connection_lost   broke after connecting
 *   timeout           no complete answer within the limit
 *   invalid_response  something else than this API answered
 * `report.details.outcomeUnknown` is true when a change may have been made.
 */
export interface RemoteClient {
  /** Run one operation and return its result. */
  call(operation: string, args: JsonObject, options?: { readonly timeoutMs?: number }): Promise<JsonObject>;
  /** GET operations: what this key may use, and who it is. */
  operations(): Promise<JsonObject>;
  /** PUT one upload chunk. */
  putChunk(projectId: string, uploadId: string, offset: number, chunk: Uint8Array): Promise<JsonObject>;
  /**
   * GET an artifact from byte `start`; resolves once the response headers are in.
   * Time limits end there: the caller reads the body and handles its errors.
   */
  getArtifact(projectId: string, artifactId: string, start: number): Promise<IncomingMessage>;
}

const CONNECT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;

const EXIT_CODES: ReadonlyMap<string, number> = new Map([
  ['invalid_request', EXIT_USAGE],
  ['stale_revision', EXIT_CONFLICT],
  ['conflict', EXIT_CONFLICT],
  ['project_busy', EXIT_CONFLICT],
  ['unauthenticated', EXIT_DENIED],
  ['forbidden', EXIT_DENIED],
]);

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Never repeats the input in a message: people paste URLs with credentials in them. */
function serviceOrigin(input: string): string {
  const url = URL.canParse(input) ? new URL(input) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new UsageError('The service URL (--url or OCC_URL) must be an address without a path, such as https://edit.example.com or http://127.0.0.1:15199.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:' && host !== 'localhost' && !isLoopbackAddress(host)) {
    throw new UsageError('Plain http would send the key unencrypted to another machine. Use https, or open an SSH tunnel and connect to http://127.0.0.1:<port>.');
  }
  return url.origin;
}

function singleToken(text: string, source: string): string {
  const token = text.trim();
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw failure(EXIT_DENIED, 'unauthenticated', `${source} must contain one token and nothing else.`);
  }
  return token;
}

async function readTokenFile(path: string, missing: string): Promise<string> {
  const text = await readFile(path, 'utf8').catch(() => {
    throw failure(EXIT_DENIED, 'unauthenticated', missing);
  });
  return singleToken(text, `The token file ${path}`);
}

/** The token of the service on this machine, from the same places as `occ mcp`. Never creates one. */
async function localServiceToken(): Promise<string> {
  await loadServiceToken();
  const configured = process.env.OPENCHATCUT_MCP_TOKEN?.trim();
  if (configured) return singleToken(configured, 'OPENCHATCUT_MCP_TOKEN');
  const { runtimeProfile } = await import('../server/runtime-profile.ts');
  const profile = runtimeProfile();
  return readTokenFile(
    mcpTokenPath(profile.mode === 'isolated-dev' ? { profileId: profile.id } : {}),
    'There is no service on this machine yet. Start one with `occ serve`, or set OCC_URL and OCC_TOKEN_FILE to use another machine.',
  );
}

/** Where `occ serve` listens by default. */
function localServiceUrl(): string {
  const port = process.env.OPENCHATCUT_PORT ?? '5199';
  // An empty one would mean port 80, and the operator token would go to whatever answers there.
  if (!/^\d+$/.test(port) || Number(port) > 65535) {
    throw new UsageError('OPENCHATCUT_PORT must be the port of the service on this machine, such as 5199.');
  }
  return `http://127.0.0.1:${port}`;
}

function timeLimit(line: CommandLine): { readonly timeoutMs?: number } {
  const text = flagText(line, 'timeout');
  if (text === undefined) return {};
  const seconds = Number(text);
  if (!/^\d+$/.test(text) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
    throw new UsageError(`--timeout expects whole seconds from 1 to ${MAX_TIMEOUT_SECONDS}.`);
  }
  return { timeoutMs: seconds * 1000 };
}

/** Reads --url/OCC_URL, --token-file/OCC_TOKEN_FILE and --timeout; the local service by default. */
export async function remoteTarget(line: CommandLine): Promise<RemoteTarget> {
  const url = flagText(line, 'url') ?? process.env.OCC_URL;
  const tokenFile = flagText(line, 'token-file') ?? process.env.OCC_TOKEN_FILE;
  const limit = timeLimit(line);
  const origin = serviceOrigin(url ?? localServiceUrl());
  if (tokenFile !== undefined) {
    // Does not repeat the value: people pass the token itself by mistake.
    const missing = 'Cannot read the token file. --token-file and OCC_TOKEN_FILE take the path of a file with the token, not the token itself.';
    return { origin, token: await readTokenFile(tokenFile, missing), ...limit };
  }
  if (url !== undefined) {
    // The operator token belongs to this machine and must not travel to the given one.
    throw new UsageError('A service URL needs a machine key. Pass --token-file or set OCC_TOKEN_FILE. `occ key create` on the server makes a key.');
  }
  return { origin, token: await localServiceToken(), ...limit };
}

/** The operation that shows whether a change was made; undefined when `operation` only reads. */
function outcomeCheck(operation: string): string | undefined {
  if (/^(?:list|get|read|inspect|describe|render)(?:_|$)/.test(operation)) return undefined;
  if (operation === 'propose_edit') return 'list_proposals';
  if (operation === 'start_export') return 'list_jobs';
  // The upload says "imported" before the project has it.
  if (operation === 'import_upload') return 'list_assets';
  // The list of versions can stay the same.
  if (operation === 'restore_version') return 'read_timeline';
  if (operation === 'approve_action' || operation === 'reject_action') return 'list_approvals';
  const record = /_(project|asset|upload|proposal|question|version|job|artifact)s?$/.exec(operation)?.[1];
  return record ? `list_${record}s` : 'read_timeline';
}

interface Exchange {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly timeoutMs?: number;
  /** Set when the request changes something: the operation that shows whether it did. */
  readonly check?: string;
}

export function createRemoteClient(target: RemoteTarget): RemoteClient {
  const secure = target.origin.startsWith('https:');

  function noAnswer(code: string, message: string, check: string | undefined): CliError {
    return check === undefined
      ? failure(EXIT_UNREACHABLE, code, message)
      : failure(
        EXIT_UNREACHABLE,
        code,
        `${message} It is not known whether the change was made: look with ${check} before you try again.`,
        { outcomeUnknown: true },
      );
  }

  function notThisApi(status?: number, check?: string): CliError {
    const redirect = status !== undefined && status >= 300 && status < 400;
    const answered = `sent an answer that is not from the API of CTD Edit Studio (${status === undefined ? 'not HTTP' : `HTTP ${status}`})`;
    return noAnswer(
      'invalid_response',
      `${target.origin} ${redirect ? 'redirects to another address' : answered}. Check the service URL and that this service has the remote API.`,
      check,
    );
  }

  /** The service's own failure. It must not carry the token, even if the server echoes it. */
  function rejected(error: JsonObject): CliError {
    const hide = (text: string): string => text.replaceAll(target.token, '[token]');
    const { code, message, details } = JSON.parse(JSON.stringify(error, (_key, value: unknown) => {
      if (typeof value === 'string') return hide(value);
      return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [hide(key), entry])) : value;
    })) as { code: string; message: string; details?: unknown };
    return failure(EXIT_CODES.get(code) ?? EXIT_FAILURE, code, message, details);
  }

  async function readResult(res: IncomingMessage, check?: string): Promise<JsonObject> {
    const status = res.statusCode ?? 0;
    // A gateway can fail after it passed the request on. Any other foreign answer
    // means that the request never reached the service.
    const foreign = notThisApi(status, status >= 500 ? check : undefined);
    if (!/^application\/json\b/i.test(res.headers['content-type'] ?? '')) throw foreign;
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk as Buffer);
    let answer: unknown;
    try {
      answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // Perhaps the service's answer, cut off by a gateway that then closed normally.
      throw notThisApi(status, check);
    }
    if (isObject(answer)) {
      const { ok, result, error } = answer;
      if (status === 200 && ok === true && isObject(result)) return result;
      if (status >= 400 && ok === false && isObject(error)
        && typeof error.code === 'string' && typeof error.message === 'string') throw rejected(error);
    }
    throw foreign;
  }

  /** Sends one request once. The time limit covers it until `receive` is done. */
  async function exchange<T>(
    { method, path, headers, body, timeoutMs = target.timeoutMs, check }: Exchange,
    receive: (res: IncomingMessage) => Promise<T>,
  ): Promise<T> {
    let connected = false;
    let expiredAfterMs: number | undefined;
    const req = (secure ? httpsRequest : httpRequest)(new URL(target.origin), {
      method,
      path: `${API_PREFIX}/${path}`,
      // A new connection each time. On a reused one, a failure could not be told
      // apart from a service that had already closed it.
      agent: false,
      headers: {
        ...headers,
        Authorization: `Bearer ${target.token}`,
        ...(body ? { 'Content-Length': String(body.byteLength) } : {}),
      },
    });
    const expireAfter = (ms: number): NodeJS.Timeout => setTimeout(() => {
      expiredAfterMs = ms;
      req.destroy();
    }, ms);
    const connectTimer = expireAfter(CONNECT_TIMEOUT_MS);
    const timer = timeoutMs === undefined ? undefined : expireAfter(timeoutMs);
    req.once('socket', (socket) => socket.once(secure ? 'secureConnect' : 'connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      // Without a time limit, this is what notices that the other machine is gone.
      socket.setKeepAlive(true, CONNECT_TIMEOUT_MS);
    }));
    try {
      const response = new Promise<IncomingMessage>((resolve, reject) => {
        req.once('response', resolve);
        // Not once(): a socket error after the response is reported here as well as on the
        // response. HPE_ is Node's parser: what came back is not HTTP.
        req.on('error', (error: NodeJS.ErrnoException) => (
          reject(error.code?.startsWith('HPE_') ? notThisApi(undefined, check) : error)
        ));
        // Without a listener Node drops the connection and reports nothing.
        req.once('upgrade', (res, socket) => {
          socket.destroy();
          reject(notThisApi(res.statusCode));
        });
      });
      req.end(body);
      return await receive(await response);
    } catch (error) {
      req.destroy();
      if (error instanceof CliError) throw error;
      const limit = expiredAfterMs === undefined ? undefined : `within ${expiredAfterMs / 1000} seconds`;
      if (!connected) {
        const { code, message } = error as NodeJS.ErrnoException;
        throw failure(
          EXIT_UNREACHABLE,
          'unreachable',
          `Cannot connect to ${target.origin} (${limit ? `no connection ${limit}` : code ?? message}). Nothing was sent. Check the URL, that the service runs and that the SSH tunnel is open if you use one.`,
        );
      }
      throw limit
        ? noAnswer('timeout', `${target.origin} did not answer ${limit}.`, check)
        : noAnswer('connection_lost', `The connection to ${target.origin} broke before the answer arrived.`, check);
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(timer);
    }
  }

  return {
    call(operation, args, { timeoutMs } = {}) {
      const check = outcomeCheck(operation);
      return exchange({
        method: 'POST',
        path: encodeURIComponent(operation),
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify(args)),
        timeoutMs,
        check,
      }, (res) => readResult(res, check));
    },
    operations: () => exchange({ method: 'GET', path: 'operations' }, (res) => readResult(res)),
    putChunk(projectId, uploadId, offset, chunk) {
      const check = 'get_upload';
      return exchange({
        method: 'PUT',
        path: `uploads/${encodeURIComponent(projectId)}/${encodeURIComponent(uploadId)}?offset=${offset}`,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
        check,
      }, (res) => readResult(res, check));
    },
    getArtifact: (projectId, artifactId, start) => exchange({
      method: 'GET',
      path: `artifacts/${encodeURIComponent(projectId)}/${encodeURIComponent(artifactId)}`,
      headers: start > 0 ? { Range: `bytes=${start}-` } : {},
    }, async (res) => {
      const page = res.headers['content-type']?.startsWith('text/html');
      const complete = start === 0 && res.statusCode === 200 && !page;
      const rest = res.statusCode === 206 && res.headers['content-range']?.startsWith(`bytes ${start}-`);
      if (complete || rest) return res;
      await readResult(res);
      throw notThisApi(res.statusCode);
    }),
  };
}
