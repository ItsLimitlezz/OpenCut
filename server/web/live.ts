// Answers that take long, such as an event stream or a download, must end when their reader loses access.
import type { ServerResponse } from 'node:http';
import type { Accounts, WebSession } from './contract.ts';

const RECHECK_MS = 2000;

/** Asks every two seconds while the answer is open, and cuts the connection once the answer is no. */
export function trackLive(res: ServerResponse, stillAllowed: () => boolean): void {
  if (res.closed) return;
  const timer = setInterval(() => {
    try {
      if (stillAllowed()) return;
    } catch (error) {
      console.error('[web] could not check the access of an open connection:', error);
    }
    res.destroy();
  }, RECHECK_MS).unref();
  res.once('close', () => clearInterval(timer));
}

/** Ends the answer when the session does, or when its person gets another role in one of the projects. */
export function watchAccess(
  res: ServerResponse,
  accounts: Accounts,
  token: string,
  { user }: WebSession,
  projectIds: readonly string[],
): void {
  const roles = () => (user.isAdmin ? '' : projectIds.map((id) => accounts.roleIn(user, id)).join());
  const atFirst = roles();
  trackLive(res, () => accounts.sessionFor(token)?.user.isAdmin === user.isAdmin && roles() === atFirst);
}
