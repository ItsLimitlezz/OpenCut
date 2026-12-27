// The keys for outside agents, as the server has them.
import { AGENT_KEYS_PATH, type AgentKeyChange, type AgentKeys, type CreatedAgentKey } from '../../shared/agent-keys';
import { readCertificate } from './agentSetup';
import { callRoute } from './headlessClient';
import { within } from './patience';

const ANSWER_MS = 30_000;
const CERTIFICATE_PATH = '/openchatcut.crt';

export const loadAgentKeys = (): Promise<AgentKeys> => callRoute(AGENT_KEYS_PATH, { signal: within(ANSWER_MS) });

export const createAgentKey = (wish: Omit<Extract<AgentKeyChange, { action: 'create' }>, 'action'>): Promise<CreatedAgentKey> => (
  callRoute(AGENT_KEYS_PATH, { signal: within(ANSWER_MS), body: { action: 'create', ...wish } }));

export const revokeAgentKey = (id: string): Promise<AgentKeys> => (
  callRoute(AGENT_KEYS_PATH, { signal: within(ANSWER_MS), body: { action: 'revoke', id } }));

/**
 * The certificate that the server made itself, or null when everybody trusts its certificate already. This page
 * came over the connection that the person has already chosen to trust, so nobody can have put another one there.
 */
export async function serverCertificate(): Promise<string | null> {
  const response = await fetch(CERTIFICATE_PATH, { cache: 'no-store', signal: within(ANSWER_MS) });
  return response.ok ? readCertificate(await response.text()) : null;
}
