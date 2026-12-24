// Runs occ as a process of its own for the verifies: a process can only work on one library.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';

const MAIN = join(import.meta.dirname, '../../cli/main.ts');

export interface Occ {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The JSON on stdout. */
  readonly result: any;
  /** Of the error on stderr. */
  readonly error?: { readonly code: string; readonly message: string };
}

/** With --json. `preload` is a module that the process loads first. */
export async function occ(args: readonly string[], { env = {}, preload }: { env?: NodeJS.ProcessEnv; preload?: string } = {}): Promise<Occ> {
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), ...(preload ? ['--import', preload] : []), MAIN, ...args, '--json'], {
    env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ended = Promise.withResolvers<Pick<Occ, 'status' | 'signal'>>();
  child.once('close', (status, signal) => ended.resolve({ status, signal }));
  const [out, err, { status, signal }] = await Promise.all([text(child.stdout), text(child.stderr), ended.promise]);
  const report = err.split('\n').find((line) => line.startsWith('{"error"'));
  if (status && !report) throw new Error(`occ ${args.join(' ')} failed: ${err}`);
  return { status, signal, result: out.trim() ? JSON.parse(out) : undefined, error: report && JSON.parse(report).error };
}
