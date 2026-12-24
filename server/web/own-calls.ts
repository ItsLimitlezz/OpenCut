// The agent runs of this server send their model requests to the /llm proxy of the listener that the
// run came from. They have no cookie, and every program on this machine can reach that address. So once
// a listener with accounts exists, they carry a secret that never leaves this process.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const HEADER = 'x-openchatcut-own-call';
let secret: Buffer | undefined;

/** From now on the server's own requests carry the proof that isOwnCall() wants. */
export function proveOwnCalls(): void {
  secret ??= Buffer.from(randomBytes(32).toString('base64url'));
}

/** Nothing on the desktop, whose proxy would pass the header on to the provider. */
export function ownCallHeaders(): Record<string, string> {
  return secret ? { [HEADER]: secret.toString() } : {};
}

/** Takes the proof out of the request, so that nobody behind the gate sees it. */
export function isOwnCall(req: IncomingMessage): boolean {
  const given = req.headers[HEADER];
  delete req.headers[HEADER];
  if (!secret || typeof given !== 'string') return false;
  const actual = Buffer.from(given);
  return actual.length === secret.length && timingSafeEqual(actual, secret);
}
