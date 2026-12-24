// Turns a request's bearer token into the principal every operation is checked against.
import type { IncomingMessage } from 'node:http';
import { externalMcpAuthorized } from '../editor-auth.ts';
import { OPERATOR, type Principal } from './contract.ts';
import { principalForToken } from './machine-keys.ts';

/** Who sent this request, or null when its credential is missing or not valid. */
export async function authenticate(req: IncomingMessage): Promise<Principal | null> {
  if (externalMcpAuthorized(req)) return OPERATOR;
  const { authorization } = req.headers;
  return authorization?.startsWith('Bearer ') ? principalForToken(authorization.slice(7)) : null;
}
