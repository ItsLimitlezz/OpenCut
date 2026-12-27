// A forward proxy on this computer, for one run of yt-dlp. yt-dlp follows redirects and playlists by itself,
// so checking the link is not enough: here every connection goes through the check of the other imports
// (safe-public-fetch.ts), and is then made to the very address that was checked.
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { outboundProxyUrl } from '../outbound-proxy.ts';
import {
  DEFAULT_CONNECT_TIMEOUT_MS, defaultResolver, resolvePublicTarget, UnsafePublicUrlError, type PublicUrlResolver,
} from '../safe-public-fetch.ts';

/** Opens a connection to an address that was checked. */
export type Dial = (address: string, port: number, signal: AbortSignal) => Promise<Duplex>;

export interface CheckedProxyOptions {
  /** How much may come in altogether. */
  readonly maxBytes: number;
  readonly onTooMuch: () => void;
  readonly resolver?: PublicUrlResolver;
  readonly dial?: Dial;
}

export interface CheckedProxy {
  readonly url: string;
  /** The first host that was refused because it is not on the public internet. */
  readonly refused: () => string | null;
  readonly close: () => void;
}

/** Said to one side only, so they must not go on to the other. */
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** Straight, or with CONNECT through the outbound proxy of the settings. */
export const dialPublic: Dial = (address, port, signal) => new Promise((resolve, reject) => {
  const { promise, socket } = openSocket(address, port, signal);
  const timer = setTimeout(() => {
    socket()?.destroy();
    reject(Object.assign(new Error(`connect to ${address} timed out`), { code: 'ETIMEDOUT' }));
  }, DEFAULT_CONNECT_TIMEOUT_MS);
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

function openSocket(address: string, port: number, signal: AbortSignal): { promise: Promise<Duplex>; socket: () => { destroy(): void } | undefined } {
  let opening: { destroy(): void } | undefined;
  const promise = new Promise<Duplex>((resolve, reject) => {
    const outbound = outboundProxyUrl();
    if (!outbound) {
      const socket = connect({ host: address, port, signal }, () => resolve(socket)).once('error', reject);
      opening = socket;
      return;
    }
    const proxy = new URL(outbound);
    const target = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
    const { username, password } = proxy;
    const request = (proxy.protocol === 'https:' ? httpsRequest : httpRequest)({
      host: proxy.hostname.replace(/^\[|\]$/g, ''),
      port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT', path: target, signal, agent: false,
      headers: {
        host: target,
        ...(username ? { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`).toString('base64')}` } : {}),
      },
    });
    opening = request;
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the outbound proxy answered ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.once('response', (response) => {
      response.destroy();
      reject(new Error(`the outbound proxy answered ${response.statusCode}`));
    });
    request.once('error', reject);
    request.end();
  });
  return { promise, socket: () => opening };
}

function passedOn(headers: IncomingMessage['headers']): OutgoingHttpHeaders {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name)));
}

export async function startCheckedProxy({ maxBytes, onTooMuch, resolver = defaultResolver, dial = dialPublic }: CheckedProxyOptions): Promise<CheckedProxy> {
  const ending = new AbortController();
  const sockets = new Set<Duplex>();
  let received = 0;
  let refused: string | null = null;

  const keep = (socket: Duplex) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    // Whoever hangs up in the middle is not a fault of this process.
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const count = (chunk: Buffer) => {
    received += chunk.length;
    if (received <= maxBytes) return;
    close();
    onTooMuch();
  };
  const open = async (url: URL): Promise<Duplex> => {
    let target;
    try {
      target = await resolvePublicTarget(url, resolver, ending.signal);
    } catch (error) {
      if (error instanceof UnsafePublicUrlError) refused ??= url.host;
      throw error;
    }
    return keep(await dial(target.address, Number(url.port) || (url.protocol === 'https:' ? 443 : 80), ending.signal));
  };
  const status = (error: unknown) => (error instanceof UnsafePublicUrlError ? 403 : 502);

  const forward = async (request: IncomingMessage, response: ServerResponse) => {
    let url: URL;
    try {
      url = new URL(request.url ?? '');
      if (url.protocol !== 'http:') throw new Error();
    } catch {
      response.writeHead(400).end();
      return;
    }
    try {
      const socket = (await open(url)).on('data', count);
      const upstream = httpRequest({
        createConnection: () => socket, method: request.method, path: `${url.pathname}${url.search}`,
        headers: { ...passedOn(request.headers), host: url.host, connection: 'close' },
      }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, passedOn(answer.headers));
        answer.pipe(response);
        answer.once('error', () => response.destroy());
      });
      upstream.once('error', () => {
        if (response.headersSent) response.destroy();
        else response.writeHead(502).end();
      });
      response.once('close', () => socket.destroy());
      request.pipe(upstream);
    } catch (error) {
      if (!response.destroyed) response.writeHead(status(error)).end();
    }
  };

  const server = createServer((request, response) => { void forward(request, response); });
  server.on('connection', keep);
  server.on('connect', (request: IncomingMessage, client: Duplex, head: Buffer) => {
    void (async () => {
      try {
        const [, host, port] = /^(\[[\da-f:.]+\]|[^:/?#@\\]+):(\d{1,5})$/i.exec(request.url ?? '') ?? [];
        if (!host) throw new Error('not a host and port');
        const socket = await open(new URL(`${port === '80' ? 'http' : 'https'}://${host}:${port}`));
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        if (head.length) socket.write(head);
        client.pipe(socket);
        socket.on('data', count).pipe(client);
        client.once('close', () => socket.destroy());
        socket.once('close', () => client.destroy());
      } catch (error) {
        client.end(`HTTP/1.1 ${status(error)} Refused\r\nConnection: close\r\n\r\n`);
      }
    })();
  });
  const close = () => {
    ending.abort(new Error('the proxy was closed'));
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, refused: () => refused, close };
}
