// The processes of one job attempt: its worker, and Chromium, FFmpeg and whatever else it started.
import { readdir, readFile } from 'node:fs/promises';

/** Set for the worker, and inherited by what it starts. The value is the temporary folder of the attempt. */
export const ATTEMPT_ENV = 'OCC_JOB_ATTEMPT';

const readProc = (pid: number, file: string) => readFile(`/proc/${pid}/${file}`, 'utf8').catch(() => '');

/**
 * Linux only; empty elsewhere. Found by their environment, so that a process whose parent has died
 * still counts, and by their parent, because Chromium's own children hide their environment.
 */
async function processesOf(tempDir: string): Promise<number[]> {
  const pids = (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name)).map(Number);
  const known = new Set<number>();
  const children = new Map<number, number[]>();
  await Promise.all(pids.map(async (pid) => {
    const [stat, environment] = await Promise.all([readProc(pid, 'stat'), readProc(pid, 'environ')]);
    // The name comes second, in brackets, and may contain anything.
    const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!parent || state === 'Z') return;
    children.set(Number(parent), [...children.get(Number(parent)) ?? [], pid]);
    if (environment.split('\0').includes(`${ATTEMPT_ENV}=${tempDir}`)) known.add(pid);
  }));
  // A Set also visits what is added on the way.
  for (const pid of known) children.get(pid)?.forEach((child) => known.add(child));
  return [...known];
}

function signalProcess(pid: number, signal: 'SIGSTOP' | 'SIGKILL'): void {
  try {
    process.kill(pid, signal);
  } catch {
    // It has just ended.
  }
}

/** Kill everything that belongs to the attempt except `spared`. */
export async function killProcesses(tempDir: string, spared?: number): Promise<void> {
  const stopped = new Set<number>();
  for (;;) {
    const fresh = (await processesOf(tempDir)).filter((pid) => pid !== spared && !stopped.has(pid));
    if (!fresh.length) break;
    // Stopped first: a process that is still running could start another one meanwhile.
    for (const pid of fresh) {
      signalProcess(pid, 'SIGSTOP');
      stopped.add(pid);
    }
  }
  // Children first: if this process is killed meanwhile, only a living parent still leads to them.
  for (const pid of [...stopped].reverse()) signalProcess(pid, 'SIGKILL');
}

/** Memory of the whole attempt in bytes. Counts what processes share only once. */
export async function memoryOf(tempDir: string): Promise<number> {
  const sizes = await Promise.all((await processesOf(tempDir)).map(async (pid) => (
    Number(/^Pss:\s+(\d+) kB$/m.exec(await readProc(pid, 'smaps_rollup'))?.[1] ?? 0)
  )));
  return sizes.reduce((sum, size) => sum + size, 0) * 1024;
}
