import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

/**
 * Isolated Copilot home, mirroring `CODEX_HOME = ~/.openchatcut/codex`. Keeps
 * OpenChatCut's session state, config and logs out of the user's own
 * `~/.copilot` so an in-app run can never disturb their terminal CLI.
 */
export const COPILOT_HOME = join(homedir(), '.openchatcut', 'copilot');

/**
 * How to sign in on a server in Docker, whose people have no terminal in its container. Copilot itself asks
 * for the account there, and keeps the sign-in where this app starts it: this app sees neither code nor token.
 */
export function copilotSignInCommand(path: string): string | undefined {
  // Only the image of the server sets it: server/claude-code/install.ts.
  if (!process.env.OPENCHATCUT_CLAUDE_CODE_DIR?.trim()) return undefined;
  return `docker exec -it -e COPILOT_HOME=${COPILOT_HOME} ${hostname()} ${path} login`;
}
