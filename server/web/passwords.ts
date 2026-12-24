// Passwords are kept as scrypt hashes, together with the settings they were made with, so that
// stronger settings can come later without locking anybody out.
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../headless/contract.ts';
import { TaskLimiter } from '../task-limiter.ts';

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 200;

const COST = { N: 2 ** 15, r: 8, p: 3 };
const KEY_BYTES = 32;
/** One needs 32 MB and a core for a moment, so strangers who guess must not keep the whole server busy. */
const running = new TaskLimiter(2);
const MAX_WAITING = 20;

function derive(password: string, salt: Buffer, cost: typeof COST): Promise<Buffer> {
  if (running.snapshot().queued >= MAX_WAITING) {
    throw new ApiError('unavailable', 'Too many people are logging in at this moment. Try again in a minute.');
  }
  return running.run(() => new Promise((resolve, reject) => {
    // Keyboards write the same letter as one character or as two.
    scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { ...cost, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  }));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/** Takes as long without a hash, so that nobody learns from the time which logins exist. */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  if (stored === null) {
    await derive(password, Buffer.alloc(16), COST);
    return false;
  }
  const [, N, r, p, salt = '', key = ''] = stored.split('$');
  const derived = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p) });
  return timingSafeEqual(derived, Buffer.from(key, 'base64url'));
}
