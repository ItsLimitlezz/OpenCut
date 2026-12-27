import { hostname } from 'node:os';
import type { ClaudeCodeServerInstall } from '../../shared/claude-code-agent.ts';
import { folderFrom, serverProgram } from '../server-programs/install.ts';
import { clearClaudeCodeModelCache } from './models.ts';

export const claudeCodeFolder = folderFrom('OPENCHATCUT_CLAUDE_CODE_DIR');

const program = serverProgram({
  npmPackage: '@anthropic-ai/claude-code', needsScripts: true, folder: claudeCodeFolder, onInstalled: clearClaudeCodeModelCache,
});

export const startClaudeCodeInstall = program.start;

export function claudeCodeServerInstall(): ClaudeCodeServerInstall | undefined {
  const state = program.state();
  // Docker calls a container by its host name, too. So this works in every folder of the server.
  return state && { ...state, signInCommand: `docker exec -it ${hostname()} claude auth login` };
}
