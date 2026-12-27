// What the verifies of "Import from a link" share: the program that stands in for yt-dlp, and an internet
// of one local server. Import a module that isolates the library (test-library.ts) first.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { safePublicFetch, type PublicUrlResolver } from '../safe-public-fetch.ts';
import type { LinkNetwork } from './page.ts';

const SOURCE = readFileSync(new URL('./test-yt-dlp.mjs', import.meta.url), 'utf8');

export interface Note { readonly args: string[]; readonly env: Record<string, string>; readonly cwd: string; readonly pid: number; readonly child?: number }

/** The bytes of a program that says it is `version`, and writes down how it was called in `notes`. */
export function fakeProgram(version: string, notes: string): Buffer {
  const code = Buffer.from(`globalThis.FAKE = ${JSON.stringify({ version, notes })};\n${SOURCE.replace(/^\/\/.*$/gm, '')}`).toString('base64');
  return Buffer.from(`#!/bin/sh\nexec "${process.execPath}" -e "import('data:text/javascript;base64,${code}')" yt-dlp "$@"\n`);
}
export function writeProgram(path: string, version: string, notes: string): string {
  writeFileSync(path, fakeProgram(version, notes));
  chmodSync(path, 0o755);
  return path;
}
export const readNotes = (path: string): Note[] => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Note);

export const PUBLIC_ADDRESS = '93.184.216.34';

export interface Internet {
  readonly port: number;
  /** For PROXY_URL: with it, other processes reach this internet too, by addresses such as http://93.184.216.34/. */
  readonly proxyUrl: string;
  readonly network: LinkNetwork;
  readonly fetch: typeof safePublicFetch;
  /** Every host and path that somebody got to. */
  readonly visited: string[];
  close(): void;
}

/** Names that end in .internal-host lead into the own network, all others to a server on the internet, which `listener` plays. */
export async function startInternet(listener: RequestListener): Promise<Internet> {
  const visited: string[] = [];
  const server = createServer((req, res) => {
    visited.push(`${req.headers['x-host'] ?? req.headers.host}${req.url}`);
    listener(req, res);
  });
  server.on('connect', (_req, client) => {
    const socket = connect(port, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); });
    client.pipe(socket).pipe(client);
    client.on('error', () => socket.destroy());
    socket.on('error', () => client.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const resolver: PublicUrlResolver = async (hostname) => [{ address: hostname.endsWith('.internal-host') ? '10.0.0.7' : PUBLIC_ADDRESS, family: 4 }];
  const network: LinkNetwork = {
    resolver,
    dial: async (address) => {
      if (address !== PUBLIC_ADDRESS) throw new Error(`${address} was not checked`);
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect');
      return socket;
    },
  };
  const fetch: typeof safePublicFetch = (url, init) => safePublicFetch(url, {
    ...init, resolver,
    transport: async (request) => globalThis.fetch(`http://127.0.0.1:${port}${request.url.pathname}${request.url.search}`, {
      headers: { ...Object.fromEntries(request.headers), 'x-host': request.url.host }, redirect: 'manual', signal: request.signal,
    }),
  });
  return { port, proxyUrl: `http://127.0.0.1:${port}`, network, fetch, visited, close: () => { server.closeAllConnections(); server.close(); } };
}
