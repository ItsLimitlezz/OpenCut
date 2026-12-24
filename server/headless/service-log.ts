// The log of the service: what it would print, kept in a few files in the library that never
// grow beyond a limit. Every text loses its secrets first, on the terminal too, because what
// is printed there often ends up in a log as well.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { formatWithOptions } from 'node:util';
import { runtimeProfile } from '../runtime-profile.ts';
import { redactKnownSecrets, redactSecrets } from './redact.ts';

export const LOG_LEVELS = ['info', 'warn', 'error'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogEntry {
  /** Milliseconds since the Unix epoch. */
  readonly time: number;
  readonly level: LogLevel;
  readonly message: string;
}

export interface LogQuery {
  readonly limit?: number;
  /** Leaves out what is less serious. */
  readonly level?: LogLevel;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 5;
const MAX_MESSAGE = 8 * 1024;
/** Of what is searched for secrets. */
const MAX_TEXT = 64 * 1024;
export const DEFAULT_LOG_ENTRIES = 100;

const LEVEL_OF = { error: 'error', warn: 'warn', info: 'info', log: 'info', debug: 'info' } as const;

/** 0 is the newest. */
const fileOf = (age: number) => join(runtimeProfile().rootDir, 'headless', 'logs', age ? `service.${age}.log` : 'service.log');

function cleanMessage(text: string): string {
  // Control characters could hide a secret, or change the terminal of whoever reads the log.
  let clean = text.replace(/[^\P{Cc}\n\t]/gu, '');
  // Cut between words, so that half a secret does not pass for something else.
  if (clean.length > MAX_TEXT) clean = `${clean.slice(0, MAX_TEXT).replace(/(?:^|\s)\S*$/, '')}…`;
  clean = redactSecrets(clean);
  return clean.length > MAX_MESSAGE ? `${clean.slice(0, MAX_MESSAGE)}…` : clean;
}

function sizeOf(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

/** Appends at once and not later, because the last words before a crash matter most. */
function createWriter(): (level: LogLevel, message: string) => void {
  let size: number | undefined;
  let failed = false;
  return (level, message) => {
    // The line break comes first, so that half a line, which a crash or a full disk leaves, costs no other entry.
    const line = `\n${JSON.stringify({ time: Date.now(), level, message } satisfies LogEntry)}`;
    try {
      if (size === undefined) {
        mkdirSync(join(fileOf(0), '..'), { recursive: true, mode: 0o700 });
        size = sizeOf(fileOf(0));
      }
      if (size + Buffer.byteLength(line) > MAX_FILE_BYTES) {
        for (let age = MAX_FILES - 2; age >= 0; age -= 1) if (sizeOf(fileOf(age))) renameSync(fileOf(age), fileOf(age + 1));
        size = 0;
      }
      appendFileSync(fileOf(0), line, { mode: 0o600 });
      size += Buffer.byteLength(line);
      failed = false;
    } catch (error) {
      size = undefined;
      if (failed) return; // Said once, not for every line until it works again.
      failed = true;
      console.error('[headless] cannot write the service log:', error);
    }
  };
}

/** Writes to the files while a service runs. */
let write: ReturnType<typeof createWriter> | undefined;
const redacting = new WeakSet<Console['log']>();

/** For good: what a worker or a crash prints after the service has stopped can have secrets too. */
function redactConsole(): void {
  for (const name of Object.keys(LEVEL_OF) as Array<keyof typeof LEVEL_OF>) {
    const print = console[name];
    if (redacting.has(print)) continue;
    console[name] = (...values: unknown[]) => {
      // Nothing may be shortened before the secrets are out: half of one would not be recognised.
      // A "%s" in a secret would be taken for a placeholder, and the rest would not be recognised.
      if (values.length > 1 && typeof values[0] === 'string') values[0] = redactKnownSecrets(values[0]);
      const message = cleanMessage(formatWithOptions({ maxStringLength: Infinity }, ...values));
      print(message);
      write?.(LEVEL_OF[name], message);
    };
    redacting.add(console[name]);
  }
}

/** Everything printed through the console goes to the log too, until the returned function is called. */
export function installServiceLog(about: string): () => void {
  redactConsole();
  write = createWriter();
  write('info', `${about} started, process ${process.pid}`);
  return () => {
    write?.('info', `${about} stopped`);
    write = undefined;
  };
}

/** Log what a worker prints, each line with `prefix`. It does not print by itself, because it does not know every secret. */
export function logOutput(output: Readable, prefix: string): void {
  let rest = '';
  const print = (line: string) => { if (line.trim()) console.warn(`${prefix} ${line}`); };
  let skipping = false;
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    const lines = (rest + chunk).split(/[\r\n]+/);
    rest = lines.pop()!;
    for (const line of lines) {
      if (!skipping) print(line);
      skipping = false;
    }
    if (rest.length <= MAX_TEXT) return;
    // Not in parts, which could each have a part of a secret.
    if (!skipping) print('(left out a line that is too long)');
    skipping = true;
    rest = '';
  });
  output.once('end', () => { if (!skipping) print(rest); });
  output.on('error', () => undefined); // The process has gone.
}

/** Undefined for what is not an entry, such as half a line. */
function parseLine(line: string): LogEntry | undefined {
  try {
    const { time, level, message } = JSON.parse(line) as LogEntry;
    return Number.isFinite(time) && LOG_LEVELS.includes(level) && typeof message === 'string' ? { time, level, message } : undefined;
  } catch {
    return undefined;
  }
}

function textOf(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/**
 * The newest entries, the oldest of them first. Works without a running service.
 * In one go, because a file that is renamed between two reads would be read twice.
 */
export function readServiceLog({ limit = DEFAULT_LOG_ENTRIES, level = 'info' }: LogQuery): LogEntry[] {
  const wanted = LOG_LEVELS.slice(LOG_LEVELS.indexOf(level));
  const newestFirst: LogEntry[] = [];
  for (let age = 0; age < MAX_FILES; age += 1) {
    for (const line of textOf(fileOf(age)).split('\n').reverse()) {
      // Read only as much as is needed: a file has thousands of lines.
      if (newestFirst.length === limit) return newestFirst.reverse();
      const entry = parseLine(line);
      // Redacted again, because the service may have learned of a secret since.
      if (entry && wanted.includes(entry.level)) newestFirst.push({ ...entry, message: redactSecrets(entry.message) });
    }
  }
  return newestFirst.reverse();
}
