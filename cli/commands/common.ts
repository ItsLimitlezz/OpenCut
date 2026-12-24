// Shared plumbing for the command modules: project selection and flag checking.
import { flagText, GLOBAL_FLAGS, type CommandLine } from '../args.ts';
import { ApiError } from '../../server/headless/contract.ts';
import { EXIT_FAILURE, EXIT_USAGE, failure, UsageError } from '../errors.ts';

export { GLOBAL_FLAGS };

/** A command's own view of the line: positionals after its own name. */
export function subLine(commandLine: CommandLine, positionals: readonly string[]): CommandLine {
  return { positionals, flags: commandLine.flags };
}

/** `<project>` positional wins over `--project`; both may be omitted (newest project). */
export function projectReference(commandLine: CommandLine, index = 0): string | undefined {
  return commandLine.positionals[index] ?? flagText(commandLine, 'project');
}

export function requirePositional(commandLine: CommandLine, index: number, label: string): string {
  const value = commandLine.positionals[index];
  if (value === undefined || !value.trim()) {
    throw new UsageError(`missing ${label}`);
  }
  return value;
}

/** Ignoring the rest would, for example, revoke only the first of two keys. */
export function rejectExtraArguments(line: CommandLine, expected: number, hint: string): void {
  if (line.positionals.length > expected) throw new UsageError(`too many arguments: ${hint}`);
}

/** `1920x1080` / `1080p` / `2160p` → [width, height]. */
export function parseSize(input: string): [number, number] {
  const shorthand = /^(\d{3,4})p$/i.exec(input.trim());
  if (shorthand) {
    const height = Number(shorthand[1]);
    const width = Math.round((height * 16) / 9 / 2) * 2;
    return [width, height];
  }
  const pair = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i.exec(input.trim());
  if (!pair) throw new UsageError(`--size expects WIDTHxHEIGHT (for example 1920x1080), got "${input}"`);
  return [Number(pair[1]), Number(pair[2])];
}

export function positiveInteger(input: string, flag: string): number {
  const value = Number(input);
  if (!Number.isInteger(value) || value <= 0) {
    throw new UsageError(`--${flag} expects a positive integer, got "${input}"`);
  }
  return value;
}

/** Frames are the editor's unit, seconds are a human's: accept `240`, `240f`, or `4s`. */
export function parseFrames(input: string, fps: number, flag: string): number {
  const text = input.trim().toLowerCase();
  const seconds = /^([0-9]*\.?[0-9]+)s$/.exec(text);
  if (seconds) return Math.round(Number(seconds[1]) * fps);
  const frames = /^([0-9]+)f?$/.exec(text);
  if (frames) return Number(frames[1]);
  throw new UsageError(`--${flag} expects frames (240) or seconds (4s), got "${input}"`);
}

/** What the service would tell a client, as an error of this command. */
export async function withApiErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw failure(error.code === 'invalid_request' ? EXIT_USAGE : EXIT_FAILURE, error.code, error.message);
  }
}
