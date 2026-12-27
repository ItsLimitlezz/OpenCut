// Starts yt-dlp: without a shell, without the settings, plugins and keys of whoever runs the app, and in a
// process group of its own, so that nothing it started is left behind.
import type { ChildProcess } from 'node:child_process';
import { spawnSync } from 'node:child_process';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { ATTEMPT_ENV } from '../headless/job-processes.ts';
import { spawnMediaProcess } from '../media-process.ts';

/** Nothing of the user's own: no settings, no plugins, and no scripts that yt-dlp would fetch by itself. */
export const ISOLATED = ['--ignore-config', '--no-plugin-dirs', '--no-remote-components', '--color', 'never'] as const;
/** Current YouTube wants a script to be run. This process is Node, or Electron, which can be Node. */
export const JS_RUNTIME = ['--no-js-runtimes', '--js-runtimes', `node:${process.execPath}`] as const;

const MAX_OUTPUT = 64 * 1024 * 1024;
const MAX_ERRORS = 64 * 1024;

const running = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // The whole group has just ended.
  }
}

/** Also on the way out of the process: a download must not outlive the app that wanted it. */
process.on('exit', () => { for (const child of running) killTree(child); });

/** Only what a program needs to start. Keys and tokens of the app are not in it, whatever they are called. */
export function toolEnvironment(workDir: string, proxyUrl = ''): NodeJS.ProcessEnv {
  const windows = process.env.SystemRoot ?? 'C:\\Windows';
  const kept = ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', ATTEMPT_ENV]
    .flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]] as const]));
  const temporary = join(workDir, 'tmp');
  return {
    ...Object.fromEntries(kept),
    PATH: process.platform === 'win32' ? [join(windows, 'System32'), windows].join(delimiter) : '/usr/local/bin:/usr/bin:/bin',
    // It unpacks itself here, which is why the folder must go away even when the program was killed.
    TMPDIR: temporary, TMP: temporary, TEMP: temporary,
    HOME: workDir, USERPROFILE: workDir, APPDATA: workDir, LOCALAPPDATA: workDir, XDG_CONFIG_HOME: workDir, XDG_CACHE_HOME: workDir,
    LANG: 'C.UTF-8', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
    // For FFmpeg, should yt-dlp leave a download to it.
    ...(proxyUrl ? { http_proxy: proxyUrl, https_proxy: proxyUrl, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl } : {}),
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  };
}

export interface ToolRun {
  readonly tool: string;
  readonly args: readonly string[];
  readonly workDir: string;
  readonly proxyUrl?: string;
  readonly signal: AbortSignal;
  readonly onLine?: (line: string) => void;
}
export interface ToolEnd { readonly code: number | null; readonly stdout: string; readonly stderr: string }

/** Resolves when the program and everything it started are gone. Rejects with the reason of `signal`, or if it cannot start. */
export async function runTool({ tool, args, workDir, proxyUrl, signal, onLine }: ToolRun): Promise<ToolEnd> {
  signal.throwIfAborted();
  await mkdir(join(workDir, 'tmp'), { recursive: true });
  const child = spawnMediaProcess(tool, [...args], {
    cwd: workDir, env: toolEnvironment(workDir, proxyUrl), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  });
  running.add(child);
  const kill = () => killTree(child);
  signal.addEventListener('abort', kill, { once: true });
  let stdout = '';
  let stderr = '';
  let tooMuch = false;
  child.stderr!.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-MAX_ERRORS); });
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (onLine) return onLine(line);
    if (stdout.length + line.length > MAX_OUTPUT) {
      tooMuch = true;
      return kill();
    }
    stdout += `${line}\n`;
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    if (tooMuch) throw new Error('yt-dlp wrote too much');
    return { code, stdout, stderr };
  } finally {
    signal.removeEventListener('abort', kill);
    // What it started may still run when it has ended by itself.
    kill();
    running.delete(child);
  }
}

const WORK_PREFIX = '.link-';
/** Longer than any import may take. */
const STALE_MS = 3 * 60 * 60_000;

/** Folders of a process that was killed. Another process may be using the same library, so only old ones go. */
async function sweep(parent: string): Promise<void> {
  const names = (await readdir(parent).catch(() => [])).filter((name) => name.startsWith(WORK_PREFIX));
  await Promise.all(names.map(async (name) => {
    const path = join(parent, name);
    const age = await stat(path).then(({ birthtimeMs, mtimeMs }) => Date.now() - Math.max(birthtimeMs, mtimeMs), () => 0);
    if (age > STALE_MS) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }));
}

/** Gives `work` a new folder inside `parent`, and removes it with everything in it afterwards. */
export async function withWorkFolder<Result>(parent: string, work: (folder: string) => Promise<Result>): Promise<Result> {
  await mkdir(parent, { recursive: true });
  await sweep(parent);
  const folder = join(parent, `${WORK_PREFIX}${randomUUID()}`);
  await mkdir(folder);
  try {
    return await work(folder);
  } finally {
    // On Windows a file of a program that was just killed can stay locked for a moment.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
}

/** The FFmpeg of the app, unless that is only a name to look up. */
export const ffmpegLocation = (ffmpeg: string): string[] => (isAbsolute(ffmpeg) && dirname(ffmpeg) ? ['--ffmpeg-location', ffmpeg] : []);
