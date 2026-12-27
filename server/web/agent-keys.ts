// The keys with which people let their own agent work here, such as Claude Code on their computer. A key acts
// for its account, see key-access.ts. The thinking of the agent is paid by that person, never by this server.
import type { ServerResponse } from 'node:http';
import {
  ADMIN_KEY_SCOPES, AGENT_KEY_SCOPES, type AgentKey, type AgentKeyChange, type AgentKeys, type AgentKeyScope,
  type CreatedAgentKey, KEY_DAYS, MAX_KEYS,
} from '../../shared/agent-keys.ts';
import { listExternalProjects } from '../external-agent/projects.ts';
import { ApiError } from '../headless/contract.ts';
import { withLock } from '../headless/lock.ts';
import { isUsable, issueMachineKey, lastUseOf, listMachineKeys, type MachineKey, readWebKey, revokeMachineKey } from '../headless/machine-keys.ts';
import { countAttempt, forgetAttempt, passwordLimits } from './attempts.ts';
import type { WebCall } from './contract.ts';

const DAY = 86_400_000;
/** So long an expired key stays in the list, to say why an agent stopped working. */
const SHOW_EXPIRED_MS = 30 * DAY;

type Create = Extract<AgentKeyChange, { action: 'create' }>;

async function projectsOf({ accounts, session: { user } }: WebCall): Promise<AgentKeys['projects']> {
  return (await listExternalProjects()).flatMap(({ id, name }) => {
    const role = user.isAdmin ? 'owner' : accounts.roleIn(user, id);
    return role ? [{ id, name, role }] : [];
  });
}

/** Without those that the operator made for SSH: they belong to nobody here. */
const webKeys = async () => (await listMachineKeys()).filter((key) => key.userId !== undefined);

async function shown(key: MachineKey, { accounts, session: { user } }: WebCall, projects: AgentKeys['projects']): Promise<AgentKey> {
  const { id, name, projectId, createdAt, expiresAt, userId } = key;
  const stored = await readWebKey(id);
  const lastUsedAt = await lastUseOf(key);
  const projectName = projects.find((project) => project.id === projectId)?.name;
  return {
    id, name, createdAt, expiresAt: expiresAt!,
    scopes: key.scopes as readonly AgentKeyScope[],
    project: projectId === undefined ? null : { id: projectId, ...(projectName === undefined ? {} : { name: projectName }) },
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    owner: accounts.personOf(userId!),
    isOwn: userId === user.id,
    isBlocked: !stored || accounts.userOfKey(stored) === null,
  };
}

async function list(call: WebCall): Promise<AgentKeys> {
  const { user } = call.session;
  const projects = await projectsOf(call);
  const keys = (await webKeys()).filter((key) => (
    (user.isAdmin || key.userId === user.id) && key.revokedAt === undefined && key.expiresAt! > Date.now() - SHOW_EXPIRED_MS));
  return { keys: await Promise.all(keys.map((key) => shown(key, call, projects))), projects, isAdmin: user.isAdmin };
}

/** What the page sends is only a wish. */
function requireRequest(body: Record<string, unknown>, isAdmin: boolean): Create {
  const { name, scopes, projectId, days, password } = body as Partial<Create>;
  if (typeof name !== 'string' || typeof password !== 'string' || !Array.isArray(scopes)
    || (projectId !== undefined && typeof projectId !== 'string')) {
    throw new ApiError('invalid_request', 'A key needs a name, scopes and the password of the account.');
  }
  if (!KEY_DAYS.some((choice) => choice === days)) throw new ApiError('invalid_request', `days must be one of ${KEY_DAYS.join(', ')}.`);
  if (!scopes.every((scope) => AGENT_KEY_SCOPES.includes(scope))) {
    throw new ApiError('invalid_request', `Choose the rights of the key from ${AGENT_KEY_SCOPES.join(', ')}.`);
  }
  if (!isAdmin && scopes.some((scope) => ADMIN_KEY_SCOPES.includes(scope))) {
    throw new ApiError('forbidden', 'Only an administrator can make a key that reaches the paid services or the folders of this server.');
  }
  return { action: 'create', name: name.trim(), scopes, days: days!, password, ...(projectId === undefined ? {} : { projectId }) };
}

/** A program in a project runs in the browser of whoever opens it, and could ask for a key too. It does not know the password. */
async function requirePassword({ req, accounts, session: { user } }: WebCall, password: string): Promise<string> {
  const limits = passwordLimits(req, user.login);
  const wait = countAttempt(limits);
  if (wait > 0) {
    throw new ApiError('too_many_attempts', `Too many attempts with a wrong password. Try again in ${Math.ceil(wait / 60_000)} minutes.`);
  }
  let digest: string | null;
  try {
    digest = await accounts.checkPassword(user, password);
  } catch (error) {
    forgetAttempt(limits); // Nobody looked at the password.
    throw error;
  }
  if (digest === null) throw new ApiError('wrong_password', 'The password is wrong.');
  forgetAttempt(limits);
  return digest;
}

async function create(call: WebCall): Promise<CreatedAgentKey> {
  const { user } = call.session;
  const { name, scopes, projectId, days, password } = requireRequest(call.body!, user.isAdmin);
  const projects = await projectsOf(call);
  if (projectId !== undefined && !projects.some(({ id }) => id === projectId)) {
    throw new ApiError('forbidden', 'You have no access to this project.');
  }
  const passwordSha256 = await requirePassword(call, password);
  // In turn, or two requests at once would both find room for one more.
  return withLock(`agent-keys:${user.id}`, async () => {
    if ((await webKeys()).filter((key) => key.userId === user.id && isUsable(key)).length >= MAX_KEYS) {
      throw new ApiError('conflict', `You already have ${MAX_KEYS} keys. Revoke one that you do not need any more.`);
    }
    const { key, token } = await issueMachineKey({
      name, scopes, projectId, expiresAt: Date.now() + days * DAY, account: { userId: user.id, passwordSha256 },
    });
    return { key: await shown(key, call, projects), token };
  });
}

async function revoke({ session: { user } }: WebCall, id: unknown): Promise<void> {
  const key = typeof id === 'string' ? await readWebKey(id) : null;
  // The same answer for a key of somebody else, which is nobody's business.
  if (!key || (key.userId !== user.id && !user.isAdmin)) throw new ApiError('not_found', 'There is no such key any more.');
  await revokeMachineKey(key.id);
}

export async function handleAgentKeys(call: WebCall, res: ServerResponse): Promise<void> {
  let result: AgentKeys | CreatedAgentKey;
  if (call.req.method === 'GET') result = await list(call);
  else if (call.body?.action === 'create') result = await create(call);
  else if (call.body?.action === 'revoke') {
    await revoke(call, call.body.id);
    result = await list(call);
  } else throw new ApiError('invalid_request', 'action must be "create" or "revoke".');
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(result));
}
