import { once } from 'node:events';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { loadOrCreateMcpToken } from '../../server/mcp-token.ts';
import { externalMcpAuthorized } from '../../server/editor-auth.ts';
import { closeMcpSessions, handleMcpRequest } from '../../server/external-agent/mcp.ts';
import { trustedLoopback } from '../../server/project-store-http-auth.ts';
import { runtimeProfile } from '../../server/runtime-profile.ts';
import { seedKeystore } from '../../server/keystore.ts';
import { uploadDir } from '../../server/media-dir.ts';
import { setUploadsDirProvider } from '../../server/plugins/export-rendering.ts';
import { initializeSqliteProjectStore } from '../../server/storage/sqlite-store.ts';
import { flagText, rejectUnknownFlags, type CommandLine } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { printJson, writeStdout } from '../output.ts';
import { checkRuntime } from './doctor.ts';

export async function runServeCommand(line: CommandLine, json: boolean): Promise<void> {
  rejectUnknownFlags(line, ['port', 'data-dir', 'json']);
  if (line.positionals.length) throw new UsageError('serve takes no positional arguments');
  const raw = flagText(line, 'port') ?? process.env.OPENCHATCUT_PORT ?? '5199';
  if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw new UsageError('Expected a port from 0 to 65535');

  // Local desktop imports are permissive by default. A service always has
  // an explicit allowlist, even when the operator supplied no configuration.
  const inbox = join(runtimeProfile().rootDir, 'import');
  const roots = process.env.AGENT_IMPORT_ROOTS?.trim() || inbox;
  if (roots.split(/[,\n]/).some(root => !isAbsolute(root.trim()))) {
    throw new UsageError('AGENT_IMPORT_ROOTS must contain absolute directory paths');
  }
  if (roots === inbox) await mkdir(inbox, { recursive: true, mode: 0o700 });
  seedKeystore({ AGENT_IMPORT_ROOTS: roots });
  const failures = (await checkRuntime()).filter(check => !check.ok);
  if (failures.length) throw new CliError(failures.map(check => `${check.name}: ${check.hint}`).join('\n'));
  await initializeSqliteProjectStore(); // Open and migrate the store before advertising readiness.
  setUploadsDirProvider(uploadDir);
  // The desktop can display an ephemeral token. An unattended bridge needs a
  // stable token that it can read independently after a service restart.
  if (!process.env.OPENCHATCUT_MCP_TOKEN?.trim()) {
    const profile = runtimeProfile();
    const credential = loadOrCreateMcpToken(profile.mode === 'isolated-dev' ? { profileId: profile.id } : {});
    if (!credential.persisted) throw new CliError('Cannot persist the MCP token. Check HOME or set OPENCHATCUT_MCP_TOKEN_FILE.');
    process.env.OPENCHATCUT_MCP_TOKEN = credential.token;
  }

  let origin: string;
  const server = createServer((req, res) => {
    const reply = (status: number, body: object) => {
      req.resume();
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (!trustedLoopback(req) || req.headers.origin) return reply(403, { error: 'Private service' });
    if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ok: true });
    if (req.url?.split('?')[0] !== '/api/external-mcp/mcp') return reply(404, { error: 'Not found' });
    if (!externalMcpAuthorized(req)) return reply(401, { error: 'Invalid MCP token' });
    void handleMcpRequest(req, res, origin).catch(() => {
      if (res.headersSent) res.destroy();
      else reply(500, { error: 'MCP request failed' });
    });
  });
  server.listen(Number(raw), '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new CliError('Missing HTTP listener');
  origin = `http://127.0.0.1:${address.port}`;
  const shutdown = async () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
    server.close();
    await closeMcpSessions();
    server.closeAllConnections();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  if (json) printJson({ origin, pid: process.pid });
  else writeStdout(`OpenChatCut headless listening on ${origin}`);
}
