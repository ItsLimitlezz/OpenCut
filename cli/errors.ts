// Failure taxonomy for `occ`. The exit code is part of the CLI's contract for
// scripts, so it lives next to the error types rather than in the printer.

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
/** The command or its arguments are wrong; running it again will not help. */
export const EXIT_USAGE = 2;
/** The project moved on, is busy, or is not in a state that allows this. */
export const EXIT_CONFLICT = 3;
/** The key is missing, not valid, or not allowed to do this. */
export const EXIT_DENIED = 4;
/** The job ran and did not succeed. */
export const EXIT_JOB_FAILED = 5;
/** No answer from the service, so the outcome may be unknown. */
export const EXIT_UNREACHABLE = 6;

/** Expected failure with a message written for a human: one line on stderr. */
export class CliError extends Error {
  // main.ts recognises these errors by name.
  override readonly name: string = 'CliError';
  readonly exitCode: number;
  /** What `--json` prints on stderr instead of the message. */
  readonly report: Readonly<Record<string, unknown>>;

  constructor(message: string, exitCode: number = EXIT_FAILURE, report?: Readonly<Record<string, unknown>>) {
    super(message);
    this.exitCode = exitCode;
    this.report = report ?? { code: exitCode === EXIT_USAGE ? 'invalid_request' : 'failed', message };
  }
}

/** An expected failure that `--json` reports with a code, and with details if there are any. */
export function failure(exitCode: number, code: string, message: string, details?: unknown): CliError {
  return new CliError(message, exitCode, { code, message, ...(details === undefined ? {} : { details }) });
}

/** Bad invocation (unknown flag or command, missing argument): usage, exit 2. */
export class UsageError extends CliError {
  override readonly name = 'UsageError';

  constructor(message: string) {
    super(message, EXIT_USAGE);
  }
}
