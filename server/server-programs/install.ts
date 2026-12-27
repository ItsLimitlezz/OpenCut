import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerInstall } from '../../shared/server-programs.ts';

/**
 * A server has no Claude Code or Codex of its own, and whoever uses it from a browser cannot install one
 * in its container. So the page offers that. Each has a folder on a volume that survives an update of the
 * server. The person signs in with the program itself: this app never sees a password or token.
 */
export interface ServerProgram {
  /** Undefined where people install it themselves, which is everywhere but in the image of the server. */
  state(): ServerInstall | undefined;
  /** Starts it, or an update to the newest version. The page asks for the state until it has ended. False where it is not offered. */
  start(): boolean;
}

interface ServerProgramOptions {
  readonly npmPackage: string;
  /** Whether npm may run the scripts of this package. Without them Claude Code has no program, only a stub. */
  readonly needsScripts: boolean;
  /** Only the image of the server sets this folder. */
  readonly folder: () => string | undefined;
  readonly onInstalled?: () => void;
}

const TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
/** Nothing else of this process: it knows the keys of the providers. */
const ENV_NAMES = [
  'PATH', 'HOME', 'LANG', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS',
];

/** The folder that an environment variable names. */
export const folderFrom = (name: string) => (): string | undefined => process.env[name]?.trim() || undefined;

/** npm's own words about what went wrong, without its advice. */
function reasonOf(error: Error, stderr: string): string {
  const lines = stderr.split('\n').filter((line) => /^npm (?:error|ERR!)/.test(line) && !/complete log|_logs/.test(line));
  return (lines.join('\n') || error.message).slice(0, 600);
}

async function install({ npmPackage, needsScripts }: ServerProgramOptions, folder: string): Promise<void> {
  const cache = await mkdtemp(join(tmpdir(), 'occ-program-install-'));
  try {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    execFile('npm', [
      'install', '--global', '--prefix', folder, '--cache', cache, '--no-audit', '--no-fund',
      needsScripts ? `--allow-scripts=${npmPackage}` : '--ignore-scripts', `${npmPackage}@latest`,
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

export function serverProgram(options: ServerProgramOptions): ServerProgram {
  let running: Promise<void> | null = null;
  let failure: string | undefined;
  return {
    state: () => (options.folder() ? { running: running !== null, ...(failure === undefined ? {} : { error: failure }) } : undefined),
    start() {
      const folder = options.folder();
      if (!folder) return false;
      running ??= install(options, folder).then(() => {
        failure = undefined;
        options.onInstalled?.();
      }, (error: unknown) => {
        failure = error instanceof Error ? error.message : String(error);
      }).finally(() => { running = null; });
      return true;
    },
  };
}
