// "Install Claude Code" and "Install Codex" on a server, with a stand-in for npm. It shows what npm gets, and
// what the page is told.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Plugin } from 'vite';
import type { ClaudeCodeAgentStatus } from '../../shared/claude-code-agent.ts';
import type { CodexAgentStatus } from '../../shared/codex-agent.ts';
import { claudeCodeAgentPlugin } from '../plugins/claude-code-agent.ts';
import { codexAgentPlugin } from '../plugins/codex-agent.ts';
import { copilotAgentPlugin } from '../plugins/copilot-agent.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'occ-program-install-verify-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));
const file = (name: string) => join(ROOT, name);
mkdirSync(file('bin'));
/** Writes down how it is called, waits for `go`, and installs the program that lies in `next`. */
writeFileSync(file('bin/npm'), `#!/bin/sh
echo "$@" > '${ROOT}/args'; env > '${ROOT}/env'; pwd > '${ROOT}/cwd'
while [ ! -f '${ROOT}/go' ]; do sleep 0.05; done
if [ -f '${ROOT}/broken' ]; then echo 'npm error code ENOTFOUND' >&2; echo 'npm error A complete log of this run is in /x' >&2; exit 1; fi
prefix=$(echo "$@" | sed 's/.*--prefix \\([^ ]*\\).*/\\1/')
mkdir -p "$prefix/bin" && cp '${ROOT}'/next/* "$prefix/bin/"
`, { mode: 0o755 });
// None of this computer's own.
Object.assign(process.env, { HOME: ROOT, PATH: `${file('bin')}:/usr/bin:/bin:${dirname(process.execPath)}`, LLM_ANTHROPIC_API_KEY: 'sk-secret' });
for (const name of ['CLAUDE_CODE', 'CODEX', 'COPILOT']) {
  delete process.env[`OPENCHATCUT_${name}_PATH`];
  delete process.env[`OPENCHATCUT_${name}_DIR`];
}

type Handler = (req: unknown, res: unknown) => void;
type Ask = (method: string, url: string, body?: object) => Promise<{ status: number; body: Record<string, unknown> }>;
/** Asks the routes of a plugin, as the page does. */
function routesOf(plugin: Plugin): Ask {
  let handle: Handler | undefined;
  (plugin.configureServer as unknown as (server: object) => void)({
    httpServer: null, middlewares: { use: (_path: string, handler: Handler) => { handle = handler; } },
  });
  return async (method, url, sent) => {
    const { promise, resolve } = Promise.withResolvers<string>();
    const res = { statusCode: 200, setHeader: () => undefined, end: resolve };
    const req = Readable.from(sent ? [Buffer.from(JSON.stringify(sent))] : []);
    handle!(Object.assign(req, { method, url, headers: {} }), res);
    const text = await promise;
    return { status: res.statusCode, body: JSON.parse(text) as Record<string, unknown> };
  };
}

interface Program {
  readonly name: string;
  readonly ask: Ask;
  readonly folderVariable: string;
  readonly npmPackage: string;
  /** The file that npm puts into its folder, and the version that it says. */
  readonly command: string;
  readonly script: string;
  readonly version: string;
}
const PROGRAMS: readonly Program[] = [{
  name: 'Claude Code',
  ask: routesOf(claudeCodeAgentPlugin()),
  folderVariable: 'OPENCHATCUT_CLAUDE_CODE_DIR',
  npmPackage: '@anthropic-ai/claude-code',
  command: 'claude',
  version: '2.9.0',
  script: `#!/bin/sh
case "$1" in --version) echo '2.9.0 (Claude Code)' ;; auth) echo '{"loggedIn":false,"authMethod":"none"}'; exit 1 ;; esac
`,
}, {
  name: 'Codex',
  ask: routesOf(codexAgentPlugin()),
  folderVariable: 'OPENCHATCUT_CODEX_DIR',
  npmPackage: '@openai/codex',
  command: 'codex',
  version: '9.9.0',
  // Its app-server, as far as the page needs it. It writes down where it keeps the sign-in and what it was started with.
  script: `#!/usr/bin/env node
if (process.argv[2] === '--version') { console.log('codex-cli 9.9.0'); process.exit(); }
const fs = require('node:fs');
fs.writeFileSync('${ROOT}/codex.json', JSON.stringify({ args: process.argv, env: process.env }));
const answers = {
  initialize: {},
  'account/read': { account: null },
  'account/login/start': { type: 'chatgptDeviceCode', loginId: 'l1', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-1234' },
};
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ id, result: answers[method] ?? {} }));
});
`,
}];

type Status = ClaudeCodeAgentStatus | CodexAgentStatus;
const FLAGS = ['go', 'broken', 'args', 'env', 'cwd'];
const forget = (...names: string[]) => { for (const name of names) rmSync(file(name), { force: true }); };
async function appears(name: string): Promise<void> {
  for (const end = Date.now() + 20_000; !existsSync(file(name)); await sleep(20)) assert(Date.now() < end, `no ${name}`);
}

for (const { name, ask, folderVariable, npmPackage, command, script, version } of PROGRAMS) {
  const folder = file(command);
  forget(...FLAGS);
  rmSync(file('next'), { recursive: true, force: true });
  mkdirSync(file('next'));
  writeFileSync(join(file('next'), command), script, { mode: 0o755 });
  const status = async () => (await ask('GET', '/status')).body as unknown as Status;
  const ended = async (): Promise<Status> => {
    for (const end = Date.now() + 20_000; Date.now() < end; await sleep(50)) {
      const now = await status();
      if (!now.serverInstall?.running) return now;
    }
    return assert.fail('it never ended');
  };

  // A computer of its own: nothing is offered, and nothing can be started.
  assert.equal((await status()).serverInstall, undefined);
  assert.equal((await ask('POST', '/install')).status, 404);
  assert(!existsSync(file('args')));

  process.env[folderVariable] = folder;
  assert.deepEqual((await status()).serverInstall?.running, false);
  assert.notEqual((await status()).version, version); // This computer can have one of its own.
  assert.equal((await ask('GET', '/install')).status, 405);

  // It fails, says why, and can be tried again.
  writeFileSync(file('broken'), '');
  writeFileSync(file('go'), '');
  await ask('POST', '/install');
  assert.equal((await ended()).serverInstall!.error, 'npm error code ENOTFOUND');
  forget(...FLAGS);

  const started = await ask('POST', '/install');
  assert.equal(started.status, 202);
  assert.equal((started.body as unknown as Status).serverInstall!.running, true);
  await appears('cwd');
  forget('args');
  await ask('POST', '/install');
  await sleep(300);
  assert(!existsSync(file('args')), 'a second click starts no second one');
  writeFileSync(file('go'), '');
  const after = await ended();
  assert.deepEqual([after.installed, after.version, after.error, after.serverInstall!.error], [true, version, undefined, undefined]);

  forget('env');
  await ask('POST', '/install');
  await ended();
  assert.match(readFileSync(file('args'), 'utf8'), new RegExp(`--prefix ${folder} .*${npmPackage}@latest`));
  assert.doesNotMatch(readFileSync(file('env'), 'utf8'), /sk-secret/, 'npm never sees a key');
  assert(!existsSync(readFileSync(file('cwd'), 'utf8').trim()), 'no download is left behind');
  console.log(`  ${name}: ok`);
}

const [claude, codex] = PROGRAMS as [Program, Program];
const { serverInstall } = (await claude.ask('GET', '/status')).body as unknown as ClaudeCodeAgentStatus;
assert.match(serverInstall!.signInCommand, /^docker exec -it \S+ claude auth login$/);
// npm may run the scripts of Claude Code, which needs them, and no others.
await codex.ask('POST', '/install');
while (((await codex.ask('GET', '/status')).body as unknown as Status).serverInstall?.running) await sleep(50);
assert.match(readFileSync(file('args'), 'utf8'), / --ignore-scripts /);

// Codex keeps its sign-in on its volume, sees no key, and cannot open the pictures on the disk of the server.
const { args, env } = JSON.parse(readFileSync(file('codex.json'), 'utf8')) as { args: string[]; env: Record<string, string> };
assert.equal(env.CODEX_HOME, file('codex/config'));
assert(!JSON.stringify(env).includes('sk-secret'));
assert(args.includes('features.view_image=false'));
// The other sign-in ends at a localhost address, which only a browser on the server itself could open.
assert.equal((await codex.ask('POST', '/login/start', { mode: 'chatgpt' })).status, 400);
assert.deepEqual((await codex.ask('POST', '/login/start', { mode: 'chatgptDeviceCode' })).body.userCode, 'ABCD-1234');

// Copilot comes with the image, so its page only needs the command that signs in.
const copilot = routesOf(copilotAgentPlugin());
process.env.OPENCHATCUT_COPILOT_PATH = file('none'); // Without starting the real one.
assert.equal((await copilot('GET', '/status')).body.serverSignInCommand, undefined);
process.env.OPENCHATCUT_COPILOT_DIR = file('copilot');
assert.match(String((await copilot('GET', '/status')).body.serverSignInCommand), /^docker exec -it \S+ npx copilot login --device-code$/);
console.log('server-programs install.verify: ok');
process.exit(); // The stand-in for Codex still runs.
