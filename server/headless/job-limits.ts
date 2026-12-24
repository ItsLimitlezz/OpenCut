// What one attempt of a job may use. A job that hangs or eats the server's memory must
// not take the service or the other jobs with it.
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { usableMemory } from '../../remotion/performance.mjs';
import { runtimeProfile } from '../runtime-profile.ts';
import { memoryOf } from './job-processes.ts';
import type { JobError } from './job-record.ts';

const MINUTE = 60_000;
const GIB = 1024 ** 3;
const CHECK_MS = 2_000;

export interface JobLimits {
  readonly attemptMs: number;
  /** Longest time without news from the task. */
  readonly stallMs: number;
  /** Shorter for phases that report often. */
  readonly phaseStallMs?: Readonly<Record<string, number>>;
  /** Of all processes of the attempt together. */
  readonly memoryBytes: number;
  /** Stop before the disks of the library and of temporary files have less than this. */
  readonly freeDiskBytes: number;
}

export const DEFAULT_LIMITS: JobLimits = {
  attemptMs: 12 * 60 * MINUTE,
  // FFmpeg may take an hour for a step without reporting anything.
  stallMs: 65 * MINUTE,
  memoryBytes: usableMemory() * 0.75,
  freeDiskBytes: GIB,
};

/** Unknown counts as enough. */
export async function freeBytes(path: string): Promise<number> {
  return statfs(path).then(({ bavail, bsize }) => bavail * bsize, () => Infinity);
}

/** Calls `onBreach` once if the attempt goes beyond its limits. */
export function watchLimits(tempDir: string, limits: JobLimits, onBreach: (error: JobError) => void): {
  /** The task is alive and in this phase. */
  heard(phase?: string): void;
  stop(): void;
} {
  // Not the time of day, which jumps when the clock of the server is set.
  const startedAt = performance.now();
  let heardAt = startedAt;
  let stallMs = limits.stallMs;
  let timer: NodeJS.Timeout;
  let stopped = false;

  async function breach(): Promise<JobError | undefined> {
    const now = performance.now();
    if (now - heardAt > stallMs) {
      return { code: 'job_timeout', message: `The job made no progress for ${Math.round(stallMs / MINUTE)} minutes and was stopped. Start it again.`, retryable: true };
    }
    if (now - startedAt > limits.attemptMs) {
      return { code: 'job_timeout', message: `The job was stopped after ${Math.round(limits.attemptMs / MINUTE / 60)} hours. Split it into shorter parts.`, retryable: false };
    }
    if (Math.min(await freeBytes(tmpdir()), await freeBytes(runtimeProfile().rootDir)) < limits.freeDiskBytes) {
      return { code: 'storage_full', message: 'The server ran out of disk space, so the job was stopped. Free some space, then start it again.', retryable: true };
    }
    if (await memoryOf(tempDir) > limits.memoryBytes) {
      return {
        code: 'job_memory_limit',
        message: `The job was stopped because it needed more than ${(limits.memoryBytes / GIB).toFixed(1)} GiB of memory. Give the server more, or make the job smaller: export a shorter range or a lower resolution, or transcribe with a smaller speech model.`,
        retryable: false,
      };
    }
    return undefined;
  }

  async function check(): Promise<void> {
    const error = await breach();
    if (stopped) return;
    if (error) onBreach(error);
    else timer = setTimeout(check, CHECK_MS);
  }
  timer = setTimeout(check, CHECK_MS);

  return {
    heard(phase) {
      heardAt = performance.now();
      if (phase !== undefined) stallMs = limits.phaseStallMs?.[phase] ?? limits.stallMs;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
