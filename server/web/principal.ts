// Who a logged-in person is for the headless API.
import { ApiError, type Principal, SCOPES } from '../headless/contract.ts';
import { type Accounts, ROLE_SCOPES, type WebSession } from './contract.ts';

/**
 * An admin may do everything everywhere. A member is always limited to one project, with what the role in
 * it allows. Without a project a member can only create one and list their own.
 */
export function principalFor({ user }: WebSession, accounts: Accounts, projectId?: string): Principal {
  const who = { id: `user:${user.id}`, name: user.name };
  if (user.isAdmin) return { ...who, scopes: SCOPES };
  if (projectId === undefined) return { ...who, scopes: ['create', 'read'], projectIds: accounts.projectsOf(user) };
  const role = accounts.roleIn(user, projectId);
  if (!role) throw new ApiError('forbidden', 'You have no access to this project. Ask an administrator of this server for it.');
  return { ...who, scopes: ROLE_SCOPES[role], projectId };
}
