// Guessing is slowed down here: a password at the login page or in the editor, and a key.
import type { IncomingMessage } from 'node:http';

const WINDOW_MS = 15 * 60_000;
const FAILURES_PER_LOGIN = 10;
const FAILURES_PER_KEY = 10;
const FAILURES_PER_ADDRESS = 30;

export type Limits = ReadonlyArray<readonly [key: string, limit: number]>;

/** Oldest first, because the time of a key starts with its first failure. */
const failures = new Map<string, { count: number; readonly until: number }>();

/** How long to wait, in milliseconds, or 0. */
export function waitFor(limits: Limits): number {
  const now = Date.now();
  for (const [key, { until }] of failures) {
    if (until > now) break;
    failures.delete(key);
  }
  return Math.max(0, ...limits.map(([key, limit]) => {
    const known = failures.get(key);
    return known && known.count >= limit ? known.until - now : 0;
  }));
}

export function countFailure(limits: Limits): void {
  for (const [key] of limits) {
    const known = failures.get(key);
    if (known) known.count += 1;
    else failures.set(key, { count: 1, until: Date.now() + WINDOW_MS });
  }
}

/** Counts an attempt before its outcome is known, or many at the same moment would all pass. Returns how long to wait if there were too many. */
export function countAttempt(limits: Limits): number {
  const wait = waitFor(limits);
  if (wait === 0) countFailure(limits);
  return wait;
}

/** For one that was right, or that nobody looked at. */
export function forgetAttempt(limits: Limits): void {
  for (const [key] of limits) {
    const known = failures.get(key);
    if (known) known.count -= 1;
  }
}

/** Only the proxy in front wrote the last entry; the ones before it are what the client claims. */
export function addressOf(req: IncomingMessage): string {
  const address = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim() || req.socket.remoteAddress || '';
  // A home has a whole IPv6 network of 64 bits, and could take another address for every attempt.
  return address.includes('.') || !address.includes(':') ? address : address.split('::')[0]!.split(':').slice(0, 4).join(':');
}

/** For a password, wherever somebody types it. */
export const passwordLimits = (req: IncomingMessage, login: string): Limits => (
  [[`login ${login.toLowerCase()}`, FAILURES_PER_LOGIN], [`address ${addressOf(req)}`, FAILURES_PER_ADDRESS]]);

/** For keys. Counted apart from passwords, so that a program with a wrong key keeps nobody from logging in. */
export function keyLimits(req: IncomingMessage, token: string): { readonly key: Limits; readonly address: Limits } {
  const address = addressOf(req);
  const [, id = ''] = token.split('.');
  return { key: [[`key ${address} ${id.slice(0, 40)}`, FAILURES_PER_KEY]], address: [[`keys ${address}`, FAILURES_PER_ADDRESS]] };
}
