import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, connect, type ListenOptions } from 'node:net';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { loadOrCreateMcpToken } from '../../server/mcp-token.ts';
import { externalMcpAuthorized } from '../../server/editor-auth.ts';
import { closeMcpSessions, handleMcpRequest } from '../../server/external-agent/mcp.ts';
import { isPathInside } from '../../server/directory-watch-import.ts';
import { registerVideoAction } from '../../server/headless/actions/video.ts';
import { API_PREFIX, ApiError } from '../../server/headless/contract.ts';
import { createHeadlessApi } from '../../server/headless/http.ts';
import { setModelPrices } from '../../server/headless/agent-models.ts';
import { loadModelPrices, loadProviderKeys, savedProviderKeys } from '../../server/headless/provider-keys.ts';
import { NOT_RUNNING, readiness } from '../../server/headless/service-status.ts';
import { loopbackHost, trustedLoopback } from '../../server/project-store-http-auth.ts';
import { runtimeProfile } from '../../server/runtime-profile.ts';
import { seedKeystore } from '../../server/keystore.ts';
import { authorizedRoots } from '../../server/local-path-import.ts';
import { isCustomUploadDir, uploadDir, uploadReadDirs } from '../../server/media-dir.ts';
import { setUploadsDirProvider } from '../../server/plugins/export-rendering.ts';
import { initializeSqliteProjectStore } from '../../server/storage/sqlite-store.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { disposeServeBundle } from '../../remotion/serve-bundle.mjs';
import { flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, writeStdout } from '../output.ts';
import { checkRuntime } from './doctor.ts';
import { openWebServer, WEB_FLAGS, webFlags } from './serve-web.ts';

/** Where `path` leads, also if the end of it does not exist yet. */
async function destinationOf(path: string): Promise<string> {
  const parent = dirname(path);
  return realpath(path).catch(async () => (parent === path ? path : join(await destinationOf(parent), basename(path))));
}

/** A key for one project may import from every root, so the files of the other projects must not be in one. */
async function refuseRootsAroundLibrary(): Promise<void> {
  const { rootDir } = runtimeProfile();
  const named = authorizedRoots();
  const roots = await Promise.all(named.map(destinationOf));
  const refuse = (index: number, where: string): never => {
    throw new UsageError(`The media root ${named[index]} in AGENT_IMPORT_ROOTS ${where} of all projects are kept, so every key could import them. Choose another folder.`);
  };
  const records = join(rootDir, 'headless');
  const realRecords = await destinationOf(records);
  const inside = roots.findIndex(root => isPathInside(realRecords, root));
  if (inside >= 0) refuse(inside, `is in ${records}, where the exports and uploads`);
  for (const folder of [rootDir, ...uploadReadDirs()]) {
    const real = await destinationOf(folder);
    const around = roots.findIndex(root => isPathInside(root, real));
    if (around >= 0) refuse(around, `contains ${folder}, where the media`);
  }
}

/** A service that crashed leaves its socket file, and listening on that path would fail. */
async function removeLeftoverSocket(path: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined);
  if (!info) return;
  if (!info.isSocket()) throw new CliError(`${path} exists and is not a socket. Choose another path for --socket.`);
  const probe = connect(path);
  const refused = await once(probe, 'connect').then(() => false, error => error.code === 'ECONNREFUSED');
  probe.destroy();
  if (!refused) throw new CliError(`The socket ${path} is in use. Stop the service behind it or choose another path for --socket.`);
  await unlink(path).catch(error => {
    throw new CliError(`Cannot replace the leftover socket ${path} (${error.code}). Delete it or choose another path for --socket.`);
  });
}

export async function runServeCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['port', 'socket', 'data-dir', 'json', ...WEB_FLAGS]);
  if (line.positionals.length) throw new UsageError('serve takes no positional arguments');
  const raw = flagText(line, 'port') ?? process.env.OPENCHATCUT_PORT ?? '5199';
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new UsageError('Expected a port from 0 to 65535');
  const socketFlag = flagText(line, 'socket');
  const socket = socketFlag === undefined ? undefined : resolve(socketFlag);
  const web = webFlags(line);

  // Local desktop imports are permissive by default. A service always has
  // an explicit allowlist, even when the operator supplied no configuration.
  const inbox = join(runtimeProfile().rootDir, 'import');
  const roots = process.env.AGENT_IMPORT_ROOTS?.trim() || inbox;
  if (roots.split(/[,\n]/).some(root => !isAbsolute(root.trim()))) {
    throw new UsageError('AGENT_IMPORT_ROOTS must contain absolute directory paths');
  }
  if (roots === inbox) await mkdir(inbox, { recursive: true, mode: 0o700 });
  try {
    seedKeystore({ ...loadProviderKeys(), ...(web && savedProviderKeys()), AGENT_IMPORT_ROOTS: roots });
    setModelPrices(loadModelPrices());
  } catch (error) {
    throw new CliError((error as Error).message);
  }
  registerVideoAction();
  await refuseRootsAroundLibrary();
  const failures = (await checkRuntime()).filter(check => !check.ok && !check.optional);
  if (failures.length) throw new CliError(failures.map(check => `${check.name}: ${check.hint}`).join('\n'));
  await initializeSqliteProjectStore(); // Open and migrate the store before advertising readiness.
  setUploadsDirProvider(uploadDir);
  // A new library has none, and is not ready without. A folder of the operator's own may be a disk that is missing.
  if (!isCustomUploadDir()) await mkdir(uploadDir(), { recursive: true });
  // The desktop can display an ephemeral token. An unattended bridge needs a
  // stable token that it can read independently after a service restart.
  if (!process.env.OPENCHATCUT_MCP_TOKEN?.trim()) {
    const profile = runtimeProfile();
    const credential = loadOrCreateMcpToken(profile.mode === 'isolated-dev' ? { profileId: profile.id } : {});
    if (!credential.persisted) throw new CliError('Cannot persist the MCP token. Check HOME or set OPENCHATCUT_MCP_TOKEN_FILE.');
    process.env.OPENCHATCUT_MCP_TOKEN = credential.token;
  }

  const api = createHeadlessApi();
  const started = Promise.withResolvers<void>();
  let isRunning = false;
  const answering = new Set<ServerResponse>();
  let origin: string;
  const track = (res: ServerResponse) => {
    answering.add(res);
    res.once('close', () => answering.delete(res));
  };
  const answer = async (req: IncomingMessage, res: ServerResponse, trusted: boolean) => {
    track(res);
    const reply = (status: number, body: object) => {
      req.resume();
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (!trusted || req.headers.origin) return reply(403, { error: 'Private service' });
    // At once, because it only says that the process lives. A start can take long.
    if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ok: true });
    if (req.method === 'GET' && req.url === '/readyz') {
      const state = isRunning ? await readiness() : NOT_RUNNING;
      return reply(state.ok ? 200 : 503, state);
    }
    await started.promise;
    if (req.url?.startsWith(`${API_PREFIX}/`)) return void api.handle(req, res);
    if (req.url?.split('?')[0] !== '/api/external-mcp/mcp') return reply(404, { error: 'Not found' });
    if (!externalMcpAuthorized(req)) return reply(401, { error: 'Invalid MCP token' });
    void handleMcpRequest(req, res, origin).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(500, { error: 'MCP request failed' });
    });
  };
  const server = createServer((req, res) => answer(req, res, trustedLoopback(req)));
  // Only this machine and its SSH users reach the socket, and it has no peer address to check.
  const socketServer = createServer((req, res) => answer(req, res, loopbackHost(req.headers.host)));
  let webServer: Server | undefined;
  let webAddress: string | undefined;
  const listen = async (listener: Server, where: ListenOptions, problem: string) => {
    listener.listen(where);
    await once(listener, 'listening').catch(error => { throw new CliError(`${problem} (${error.code}).`); });
  };
  // Node would print this itself, with every secret in it. The process ends all the same.
  process.once('uncaughtException', error => {
    console.error('[headless] the service crashed:', error);
    process.exit(1);
  });
  // Take both addresses before start(): it takes over the jobs in the library, so it must not
  // run when the address shows that a service is already there. Requests wait for it.
  try {
    await listen(server, { port: Number(raw), host: '127.0.0.1' }, `Cannot listen on port ${raw}. Check that nothing else uses it`);
    const address = server.address();
    if (!address || typeof address === 'string') throw new CliError('Missing HTTP listener');
    origin = `http://127.0.0.1:${address.port}`;
    if (socket !== undefined) {
      await removeLeftoverSocket(socket);
      const umask = process.umask(0o117); // Mode 0660 from the first moment; a chmod would come too late.
      const listening = listen(socketServer, { path: socket }, `Cannot create the socket ${socket}. Its folder must exist and be writable, and the path shorter than 108 bytes`);
      process.umask(umask);
      await listening;
    }
    await api.start().catch(error => { throw error instanceof ApiError ? new CliError(error.message) : error; });
    if (web) { // Only now, because the routes of the editor tidy up in the library too.
      try {
        webServer = await openWebServer(web, api);
        webServer.on('request', (_req, res) => track(res));
        await listen(webServer, { port: web.port, host: '127.0.0.1' }, `Cannot listen on port ${web.port} for the web editor. Choose another one with --web-port`);
        webAddress = `http://127.0.0.1:${(webServer.address() as AddressInfo).port}`;
      } catch (error) {
        await api.close();
        throw error;
      }
    }
  } catch (error) {
    for (const listener of [server, socketServer, webServer]) { // Otherwise the process would stay.
      listener?.close();
      listener?.closeAllConnections();
    }
    throw error;
  }
  isRunning = true;
  started.resolve();
  const shutdown = async () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
    isRunning = false;
    server.close();
    socketServer.close(); // Also removes the socket file.
    webServer?.close();
    const closed = Promise.all([closeMcpSessions(), api.close()]);
    // At once, because an export that waits for its bundle cannot stop before that ends.
    const cleared = Promise.race([disposeServeBundle().catch(() => undefined), delay(8000, undefined, { ref: false })]);
    await closed;
    // A running edit is written anyway, so its client should hear about it. Stopping an export
    // took up to 5 seconds, and Docker kills the service after 10.
    for (const end = Date.now() + 3000; answering.size && Date.now() < end;) await delay(20);
    server.closeAllConnections();
    socketServer.closeAllConnections();
    webServer?.closeAllConnections();
    await cleared;
    // Normally nothing is left and the process ends by itself. But Remotion closes its browser itself
    // on SIGTERM, and if a page is just opening then, Remotion's own server stays open forever.
    setTimeout(() => process.exit(), 1000).unref();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  if (json) printJson({ origin, socket, pid: process.pid, web: webAddress });
  else writeStdout(`OpenChatCut headless listening on ${origin}${socket === undefined ? '' : ` and ${socket}`}${web ? `. The editor for ${web.origin} listens on ${webAddress}` : ''}`);
}
