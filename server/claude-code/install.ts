import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClaudeCodeServerInstall } from '../../shared/claude-code-agent.ts';
import { clearClaudeCodeModelCache } from './models.ts';

/**
 * A server has no Claude Code of its own, and whoever uses it from a browser cannot install one in its
 * container. So the page offers that. The folder is on a volume and survives an update of the server.
 * The person signs in with Claude Code itself, in a terminal: this app never sees a password, code or token.
 */
const PACKAGE = '@anthropic-ai/claude-code';
const TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
/** Nothing else of this process: it knows the keys of the providers. */
const ENV_NAMES = [
  'PATH', 'HOME', 'LANG', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
];

let running: Promise<void> | null = null;
let failure: string | undefined;

/** Only the image of the server sets it. Everywhere else people install Claude Code themselves. */
const installFolder = (): string | undefined => process.env.OPENCHATCUT_CLAUDE_CODE_DIR?.trim() || undefined;

export function claudeCodeServerInstall(): ClaudeCodeServerInstall | undefined {
  if (!installFolder()) return undefined;
  return {
    running: running !== null,
    ...(failure === undefined ? {} : { error: failure }),
    // Docker calls a container by its host name, too. So this works in every folder of the server.
    signInCommand: `docker exec -it ${hostname()} claude auth login`,
  };
}

/** npm's own words about what went wrong, without its advice. */
function reasonOf(error: Error, stderr: string): string {
  const lines = stderr.split('\n').filter((line) => /^npm (?:error|ERR!)/.test(line) && !/complete log|_logs/.test(line));
  return (lines.join('\n') || error.message).slice(0, 600);
}

async function install(folder: string): Promise<void> {
  const cache = await mkdtemp(join(tmpdir(), 'occ-claude-install-'));
  try {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    execFile('npm', [
      'install', '--global', '--prefix', folder, '--cache', cache, '--no-audit', '--no-fund',
      `--allow-scripts=${PACKAGE}`, `${PACKAGE}@latest`,
    ], {
      cwd: cache,
      encoding: 'utf8',
      env: Object.fromEntries(ENV_NAMES.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]]))),
      timeout: TIMEOUT_MS,
      maxBuffer: OUTPUT_LIMIT,
    }, (error, _stdout, stderr) => { if (error) reject(new Error(reasonOf(error, stderr))); else resolve(); });
    await promise;
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

/** Starts it, or an update to the newest version. The page asks for the state until it has ended. False where it is not offered. */
export function startClaudeCodeInstall(): boolean {
  const folder = installFolder();
  if (!folder) return false;
  running ??= install(folder).then(() => {
    failure = undefined;
    clearClaudeCodeModelCache();
  }, (error: unknown) => {
    failure = error instanceof Error ? error.message : String(error);
  }).finally(() => { running = null; });
  return true;
}
