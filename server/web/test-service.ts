// The web editor as it runs on a server, for the verifies with a real browser: a real `occ serve` and the built
// page. Neither the service nor its browsers reach any other machine. Import ../headless/test-library.ts first.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { RESTART_EXIT_CODE } from './storage.ts';
import { offlineBrowser, pageBuild } from '../../src/hosted/testBrowser.ts';

const RENDERER = process.env.CC_REMOTION_BUNDLE ?? join(TEST_ROOT, 'renderer');
const BLOCKED = join(TEST_ROOT, 'blocked');

const children = new Set<ChildProcessByStdio<null, Readable, Readable>>();
let log = '';
process.prependListener('exit', (code) => {
  if (code) console.error(`The service said:\n${log.slice(-6_000)}`);
  children.forEach((child) => child.kill('SIGKILL'));
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

function startNode(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  children.add(child);
  child.once('exit', () => children.delete(child));
  child.stderr.on('data', (chunk) => { log += chunk; });
  return child;
}

/** In its own process, because webpack would block this one. A finished one can be given, like the page. */
async function buildRenderer(): Promise<void> {
  if (process.env.CC_REMOTION_BUNDLE) return;
  const [module, folder] = [import.meta.resolve('../../remotion/serve-bundle.mjs'), RENDERER].map((value) => JSON.stringify(value));
  const [status] = await once(startNode(['--import', 'tsx', '-e', `import(${module}).then((bundle) => bundle.prebuildServeBundle(${folder}))`]), 'exit');
  assert.equal(status, 0);
}

// For the service and everything that it starts. The check of the machine wants models that a checkout lacks.
const PRELOAD = `
  import { appendFileSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  import { Socket } from 'node:net';
  registerHooks({ load: (url, context, next) => (url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context)) });
  const { connect } = Socket.prototype;
  Socket.prototype.connect = function (...args) {
    const [target, second] = Array.isArray(args[0]) ? args[0] : args;
    const host = typeof target === 'object' ? target.host : typeof second === 'string' ? second : undefined;
    if (host === undefined || /^(?:127\\.|localhost$|::1$)/.test(host)) return connect.apply(this, args);
    appendFileSync(${JSON.stringify(BLOCKED)}, host + '\\n');
    return this.destroy(Object.assign(new Error('This verify has no internet.'), { code: 'ENETUNREACH' }));
  };
`;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

export interface WebService {
  readonly origin: string;
  /** Where it listens on this machine, for a proxy in front of it. */
  readonly port: number;
  /** Starts a browser that reaches only this machine. */
  readonly launcher: string;
  /** Ends the service and makes sure that it wanted nothing from another machine. */
  stop(): Promise<void>;
}

interface WebServiceOptions {
  /** The lines of settings.env, for example with a provider on this machine. */
  readonly settings?: string;
  /** The address of a proxy in front of it. */
  readonly origin?: string;
  /** Without exports it starts sooner. */
  readonly canExport?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export async function startWebService({ settings = '', origin: address, canExport = true, env = {} }: WebServiceOptions = {}): Promise<WebService> {
  const settingsFile = process.env.OPENCHATCUT_SETTINGS_FILE!;
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, settings);
  const preload = join(TEST_ROOT, 'preload.mjs');
  writeFileSync(preload, PRELOAD);
  const noProgram = join(TEST_ROOT, 'no-program.sh'); // Instead of the agents that a developer has installed.
  writeFileSync(noProgram, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const [dist, launcher, port] = await Promise.all([pageBuild(TEST_ROOT), offlineBrowser(TEST_ROOT), freePort(), canExport && buildRenderer()]);
  const origin = address ?? `http://127.0.0.1:${port}`;
  const start = () => startNode([
    '--import', 'tsx', join(import.meta.dirname, '../../cli/main.ts'), 'serve', '--port', '0', '--json',
    '--web-dir', dist, '--web-origin', origin, '--web-port', String(port),
  ], {
    NODE_OPTIONS: `--import ${preload}`, CC_REMOTION_BUNDLE: RENDERER, CC_BROWSER_EXECUTABLE: launcher, TMPDIR: TEST_ROOT,
    OPENCHATCUT_CLAUDE_CODE_PATH: noProgram, OPENCHATCUT_CODEX_PATH: noProgram, OPENCHATCUT_COPILOT_PATH: noProgram, ...env,
  });
  let service = start();
  // As Docker does, when the service wants it.
  const startAgain = () => service.once('exit', (code) => {
    if (code !== RESTART_EXIT_CODE) return;
    service = start();
    startAgain();
  });
  startAgain();
  await Promise.race([once(service.stdout, 'data'), once(service, 'exit').then(() => assert.fail('the service did not start'))]);
  return {
    origin,
    port,
    launcher,
    async stop() {
      service.kill('SIGTERM');
      assert.deepEqual(await once(service, 'exit'), [0, null]);
      assert.equal(existsSync(BLOCKED) ? readFileSync(BLOCKED, 'utf8') : '', '', 'the service wanted to reach another machine');
    },
  };
}
