// "Install Claude Code" on a server, with a stand-in for npm. It shows what npm gets, and what the page is told.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ViteDevServer } from 'vite';
import type { ClaudeCodeAgentStatus } from '../../shared/claude-code-agent.ts';
import { claudeCodeAgentPlugin } from '../plugins/claude-code-agent.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'occ-claude-install-verify-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));
const FOLDER = join(ROOT, 'claude');
mkdirSync(join(ROOT, 'bin'));
writeFileSync(join(ROOT, 'bin/npm'), `#!/bin/sh
echo "$@" > '${ROOT}/args'; env > '${ROOT}/env'; pwd > '${ROOT}/cwd'
while [ ! -f '${ROOT}/go' ]; do sleep 0.05; done
if [ -f '${ROOT}/broken' ]; then echo 'npm error code ENOTFOUND' >&2; echo 'npm error A complete log of this run is in /x' >&2; exit 1; fi
mkdir -p '${FOLDER}/bin'
cat > '${FOLDER}/bin/claude' <<'END'
#!/bin/sh
case "$1" in --version) echo '2.9.0 (Claude Code)' ;; auth) echo '{"loggedIn":false,"authMethod":"none"}'; exit 1 ;; esac
END
chmod +x '${FOLDER}/bin/claude'
`);
chmodSync(join(ROOT, 'bin/npm'), 0o755);
// None of this computer's own.
Object.assign(process.env, { HOME: ROOT, PATH: `${join(ROOT, 'bin')}:/usr/bin:/bin`, LLM_ANTHROPIC_API_KEY: 'sk-secret' });
delete process.env.OPENCHATCUT_CLAUDE_CODE_PATH;

type Handler = (req: unknown, res: unknown) => void;
let handle: Handler | undefined;
(claudeCodeAgentPlugin().configureServer as unknown as (server: ViteDevServer) => void)({
  httpServer: null, middlewares: { use: (_path: string, handler: Handler) => { handle = handler; } },
} as unknown as ViteDevServer);
async function ask(method: string, url: string): Promise<{ status: number; body: ClaudeCodeAgentStatus }> {
  const { promise, resolve } = Promise.withResolvers<string>();
  const res = { statusCode: 200, setHeader: () => undefined, end: resolve };
  handle!({ method, url, headers: {} }, res);
  const text = await promise;
  return { status: res.statusCode, body: JSON.parse(text) as ClaudeCodeAgentStatus };
}
async function ended(): Promise<ClaudeCodeAgentStatus> {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
    const { body } = await ask('GET', '/status');
    if (!body.serverInstall?.running) return body;
  }
  return assert.fail('it never ended');
}

// A computer of its own: nothing is offered, and nothing can be started.
assert.equal((await ask('GET', '/status')).body.serverInstall, undefined);
assert.equal((await ask('POST', '/install')).status, 404);
assert(!existsSync(join(ROOT, 'args')));

process.env.OPENCHATCUT_CLAUDE_CODE_DIR = FOLDER;
const before = (await ask('GET', '/status')).body;
assert.notEqual(before.version, '2.9.0'); // This computer can have one of its own.
assert.match(before.serverInstall!.signInCommand, /^docker exec -it \S+ claude auth login$/);
assert.equal((await ask('GET', '/install')).status, 405);

// It fails, says why, and can be tried again.
writeFileSync(join(ROOT, 'broken'), '');
writeFileSync(join(ROOT, 'go'), '');
await ask('POST', '/install');
assert.equal((await ended()).serverInstall!.error, 'npm error code ENOTFOUND');
rmSync(join(ROOT, 'broken'));
rmSync(join(ROOT, 'go'));
rmSync(join(ROOT, 'cwd'));

const started = await ask('POST', '/install');
assert.equal(started.status, 202);
assert.equal(started.body.serverInstall!.running, true);
while (!existsSync(join(ROOT, 'cwd'))) await sleep(20);
rmSync(join(ROOT, 'args'));
await ask('POST', '/install');
await sleep(300);
assert(!existsSync(join(ROOT, 'args')), 'a second click starts no second one');
writeFileSync(join(ROOT, 'go'), '');
const after = await ended();
assert.deepEqual([after.installed, after.version, after.account?.loggedIn, after.error, after.serverInstall!.error], [true, '2.9.0', false, undefined, undefined]);

rmSync(join(ROOT, 'env'));
await ask('POST', '/install');
await ended();
const args = readFileSync(join(ROOT, 'args'), 'utf8');
assert.match(args, new RegExp(`--prefix ${FOLDER} .*@anthropic-ai/claude-code@latest`));
assert.doesNotMatch(readFileSync(join(ROOT, 'env'), 'utf8'), /sk-secret/, 'npm never sees a key');
assert(!existsSync(readFileSync(join(ROOT, 'cwd'), 'utf8').trim()), 'no download is left behind');
console.log('claude-code install.verify: ok');
