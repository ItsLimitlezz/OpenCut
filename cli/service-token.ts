import { readFile } from 'node:fs/promises';
import { CliError } from './errors.ts';

// Share one credential source between the daemon and its stdio bridge. A
// misconfigured secret must never fall back to a different generated token.
export async function loadServiceToken(): Promise<void> {
  const path = process.env.OPENCHATCUT_MCP_TOKEN_FILE;
  if (path === undefined) return;
  if (process.env.OPENCHATCUT_MCP_TOKEN?.trim()) {
    throw new CliError('Set only one of OPENCHATCUT_MCP_TOKEN and OPENCHATCUT_MCP_TOKEN_FILE.');
  }
  const token = await readFile(path, 'utf8').catch(() => '');
  if (!/^[\x21-\x7e]+$/.test(token.trim())) {
    throw new CliError('OPENCHATCUT_MCP_TOKEN_FILE must contain a readable, nonempty single token.');
  }
  process.env.OPENCHATCUT_MCP_TOKEN = token.trim();
}
