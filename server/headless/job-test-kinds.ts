// Kinds of jobs that only the verifies know: their task dies, hangs or pays when it is told to.
// Workers get to know them too, because they inherit the --import below.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { JOB_KINDS, type JobKind, type JobTask } from './job-kinds.ts';
import { DEFAULT_LIMITS, type JobLimits } from './job-limits.ts';
import { committedEdit, editKey, type Outcome } from './job-record.ts';
import { requireProject, replaceDocument } from './transaction.ts';

if (!process.execArgv.includes(import.meta.url)) process.execArgv.push('--import', import.meta.url);

type Act = 'finish' | 'throw' | 'print' | 'die' | 'hang' | 'allocate' | 'pay' | 'die-submitting' | 'die-accepted';
export type Script = {
  readonly projectId: string;
  /** What each attempt does. */
  readonly acts: readonly Act[];
  /** File in which every attempt leaves its traces, a line each. */
  readonly trace: string;
  /** Rename the timeline when the task has finished. */
  readonly rename?: string;
};

export const tracesIn = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n') : []);

const die = () => { process.kill(process.pid, 'SIGKILL'); };

const task: JobTask<Script> = async ({ acts, trace }, { update, paid, beforePaidRequest, paidRequestAccepted }) => {
  const note = (line: string) => appendFileSync(trace, `${line}\n`);
  const act = acts[tracesIn(trace).filter((line) => line.startsWith('start')).length];
  // Like Chromium: in a process group of its own, and it does not end with its parent.
  const child = act === 'finish' ? undefined : spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
  note(`start ${process.pid} ${child?.pid ?? ''}`);
  update({ phase: 'working' });
  if (paid) {
    note(`follow ${paid.taskId}`);
    return {};
  }
  if (act === 'throw') throw new Error('the task failed');
  if (act === 'print') {
    const text = readFileSync(`${trace}.text`, 'utf8');
    process.stderr.write(text.slice(0, text.length / 2));
    await delay(200);
    process.stderr.write(`${text.slice(text.length / 2)}\n`);
    console.log(text);
    throw new Error(text);
  }
  if (act === 'pay' || act === 'die-submitting' || act === 'die-accepted') {
    const first = beforePaidRequest('fake');
    await beforePaidRequest('fake').catch(() => note('second request refused'));
    await first;
    note('request');
    if (act === 'die-submitting') die();
    await paidRequestAccepted('task-1');
    if (act === 'die-accepted') die();
  }
  if (act === 'die') die();
  const memory: Buffer[] = [];
  if (act === 'allocate') while (memory.length < 20) memory.push(Buffer.alloc(50 * 1024 * 1024, 1));
  if (act === 'hang' || act === 'allocate') await new Promise(() => {});
  return {
    tmpdir: tmpdir(), secrets: [process.env.OPENCHATCUT_MCP_TOKEN, process.env.OPENAI_API_KEY],
    oom: existsSync('/proc/self/oom_score_adj') && readFileSync('/proc/self/oom_score_adj', 'utf8').trim(),
  };
};

const scripted = (name: string, limits: Partial<JobLimits> = {}): JobKind<Script, Script> => ({
  name,
  scope: 'edit',
  lane: 'analysis',
  limits: { ...DEFAULT_LIMITS, ...limits },
  async accept(input) {
    const { revision } = await requireProject(input.projectId);
    return { input, revision, details: {}, leftovers: [] };
  },
  task: async () => task,
  committed: committedEdit,
  async commit(job, output) {
    const outcome: Outcome = { status: 'completed', output };
    const { projectId, rename } = job.request as Script;
    if (rename) {
      const { doc } = await requireProject(projectId);
      const timelines = doc.timelines.map((timeline) => ({ ...timeline, name: rename }));
      await replaceDocument({
        projectId, expectedRevision: job.revision, doc: { ...doc, timelines } satisfies ProjectDoc, alongside: { [editKey(job)]: outcome },
      });
    }
    return outcome;
  },
  failure: ({ message }) => ({ code: 'task_failed', message, retryable: false }),
});

for (const kind of [
  scripted('scripted'),
  scripted('hasty', { phaseStallMs: { working: 500 } }),
  scripted('small', { memoryBytes: 600 * 1024 * 1024 }),
  scripted('roomy', { freeDiskBytes: Number.MAX_SAFE_INTEGER }),
]) (JOB_KINDS as Map<string, JobKind>).set(kind.name, kind as unknown as JobKind);
