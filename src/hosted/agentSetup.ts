// The commands and settings with which somebody's own agent on their own computer reaches this server. They
// hold the key, so they are made in the page and never sent anywhere.
import { MCP_PATH } from '../../shared/agent-keys';

export type AgentProgram = 'claude' | 'codex' | 'cursor' | 'other';
export type AgentSystem = 'windows' | 'macos' | 'linux';

/** Under this name the programs list it. The desktop app has "openchatcut" for the editor on the same computer. */
export const SERVER_NAME = 'openchatcut-server';
const FOLDER = '.openchatcut-server';

export interface SetupStep {
  /** What to do with `code`: run it in a terminal, or put it into the file. */
  readonly kind: 'trust' | 'connect' | 'file' | 'values' | 'check';
  readonly code: string;
  readonly file?: string;
}

export interface SetupRequest {
  /** As people open the editor, such as https://edit.example. */
  readonly origin: string;
  readonly token: string;
  readonly program: AgentProgram;
  readonly system: AgentSystem;
  /** Only when the server made its certificate itself. */
  readonly certificate: string | null;
}

/** Nothing but certificates, because the text goes into a command. */
const CERTIFICATES = /^(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*)+$/;
export const readCertificate = (text: string): string | null => (CERTIFICATES.test(text) ? text.trim().replace(/\r\n/g, '\n') : null);

/**
 * Programs made with Node, such as Claude Code, and Codex do not ask the person whom to trust. They learn it from
 * a variable, which new terminals and programs get too. Trusting it in all of the computer would go further than needed.
 */
function trustCommands({ origin, program, system }: SetupRequest, certificate: string): string {
  const file = `${new URL(origin).host.replace(/[^A-Za-z0-9.-]/g, '-')}.crt`;
  const variables = ['NODE_EXTRA_CA_CERTS', ...(program === 'codex' ? ['CODEX_CA_CERTIFICATE'] : [])];
  if (system === 'windows') {
    const path = `"$HOME\\${FOLDER}\\${file}"`;
    return [
      `New-Item -ItemType Directory -Force "$HOME\\${FOLDER}" | Out-Null`,
      `@'\n${certificate}\n'@ | Set-Content -Encoding ascii ${path}`,
      ...variables.flatMap((name) => [`[Environment]::SetEnvironmentVariable('${name}', ${path}, 'User')`, `$env:${name} = ${path}`]),
    ].join('\n');
  }
  const path = `"$HOME/${FOLDER}/${file}"`;
  return [
    `mkdir -p "$HOME/${FOLDER}"`,
    `cat > ${path} <<'END'\n${certificate}\nEND`,
    ...variables.flatMap((name) => {
      const line = `export ${name}=${path}`;
      // Programs that are started without a terminal do not read the settings of the terminal.
      const forApps = program === 'cursor' && system === 'macos' ? [`launchctl setenv ${name} ${path}`] : [];
      const startFile = program === 'cursor' && system === 'linux' ? '"$HOME/.profile"' : '"$HOME/.$(basename "$SHELL")rc"';
      return [`echo '${line}' >> ${startFile}`, line, ...forApps];
    }),
  ].join('\n');
}

function connect({ origin, token, program }: SetupRequest): readonly SetupStep[] {
  const url = `${origin}${MCP_PATH}`;
  const authorization = `Bearer ${token}`;
  switch (program) {
    case 'claude': return [
      { kind: 'connect', code: `claude mcp add --transport http --scope user ${SERVER_NAME} ${url} --header "Authorization: ${authorization}"` },
      { kind: 'check', code: 'claude mcp list' },
    ];
    case 'codex': return [
      { kind: 'file', file: '~/.codex/config.toml', code: `[mcp_servers.${SERVER_NAME}]\nurl = "${url}"\nhttp_headers = { "Authorization" = "${authorization}" }` },
      { kind: 'check', code: 'codex mcp list' },
    ];
    case 'cursor': return [{
      kind: 'file', file: '~/.cursor/mcp.json',
      code: JSON.stringify({ mcpServers: { [SERVER_NAME]: { url, headers: { Authorization: authorization } } } }, null, 2),
    }];
    case 'other': return [{ kind: 'values', code: `${url}\nAuthorization: ${authorization}` }];
  }
}

export function setupSteps(request: SetupRequest): readonly SetupStep[] {
  const { certificate } = request;
  return [...(certificate ? [{ kind: 'trust' as const, code: trustCommands(request, certificate) }] : []), ...connect(request)];
}

/** What this browser runs on is what most people have in front of them. */
export function likelySystem(agent: string): AgentSystem {
  if (/Windows/i.test(agent)) return 'windows';
  return /Mac OS|Macintosh/i.test(agent) ? 'macos' : 'linux';
}
