// The keys of agents in a real browser, with the answers of the real server: with a mouse and a keyboard in the
// layout of the desktop, and with a controller and with fingers in the one for handhelds.
import { createTestProject, principal } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBrowser } from '@remotion/renderer';
import { build } from 'esbuild';
import { AGENT_KEYS_PATH } from '../../shared/agent-keys.ts';
import { handheldPage, wait } from '../../src/handheld/handheldApp.verify-support.ts';
import { padHands, touchHands } from '../../src/handheld/hands.verify-support.ts';
import { API_PREFIX, ERROR_STATUS, type ApiError, type JsonObject } from '../headless/contract.ts';
import { listMachineKeys } from '../headless/machine-keys.ts';
import { handleAgentKeys } from './agent-keys.ts';
import { readJsonObject } from './replay.ts';
import { TestAccounts } from './test-web.ts';

const project = await createTestProject('Holiday');
const accounts = new TestAccounts();
const session = accounts.sessionFor(accounts.add('ana', false, 'Ana'))!;
accounts.grantCreated(session.user.id, project.id);

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../../src/hosted/agentKeys.verify.entry.tsx', import.meta.url))],
  bundle: true, write: false, outdir: 'out', format: 'esm', jsx: 'automatic', logLevel: 'error',
  external: ['/fonts/*', '*.woff2'], define: { 'import.meta.env': '{}' },
});
const file = (extension: string) => bundle.outputFiles.find(({ path }) => path.endsWith(extension))!.contents;
const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIQ\nAAAA\n-----END CERTIFICATE-----\n';
let certificate: string | null = PEM;

/** What the page asked the headless API for, in order. Two suggestions wait there. */
const asked: string[] = [];
const proposal = (id: string, more: object = {}) => ({ id, summary: `Suggestion ${id}`, createdAt: Date.now(), createdBy: principal(['propose']), ...more });
let proposals = [proposal('one'), proposal('two', { stale: true })];
const operations: Record<string, (args: JsonObject) => object> = {
  list_proposals: () => ({ proposals }),
  read_proposal: () => ({ proposal: { ...proposals[0], changes: [{ tool: 'move_item', target: 'Title 1', impact: '1 clip changed' }] } }),
  release_writer: () => ({}),
  approve_proposal: ({ proposalId }) => { proposals = proposals.filter(({ id }) => id !== proposalId); return {}; },
  reject_proposal: ({ proposalId }) => { proposals = proposals.filter(({ id }) => id !== proposalId); return {}; },
};
const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const send = (type: string, body: string | Uint8Array, status = 200) => { res.writeHead(status, { 'Content-Type': type }).end(body); };
  const { body } = req.method === 'POST' ? await readJsonObject(req) : { body: undefined };
  if (url.pathname === AGENT_KEYS_PATH) {
    // As behind the gate, which has a verify of its own.
    await handleAgentKeys({ req, url, session, accounts, body }, res).catch(({ code, message }: ApiError) => (
      send('application/json', JSON.stringify({ code, error: message }), ERROR_STATUS[code])));
  } else if (url.pathname.startsWith(`${API_PREFIX}/`)) {
    const name = url.pathname.slice(API_PREFIX.length + 1);
    if (name !== 'list_proposals') asked.push(name);
    send('application/json', JSON.stringify({ ok: true, result: operations[name]!(body!) }));
  } else if (url.pathname === '/openchatcut.crt') send('application/x-x509-ca-cert', certificate ?? '', certificate ? 200 : 404);
  else if (url.pathname === '/app.js') send('text/javascript', file('.js'));
  else if (url.pathname === '/app.css') send('text/css', file('.css'));
  else send('text/html; charset=utf-8', '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>');
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const DIALOG = '[role=dialog]';
const browser = await openBrowser('chrome', { logLevel: 'error' });
async function open(path: string, width: number, height: number, pad = false) {
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
  const app = await handheldPage(page, origin, { pad });
  await app.resize(width, height);
  await app.open(path);
  await app.until(`document.querySelector('#root button')`, 'the page');
  return app;
}
type App = Awaited<ReturnType<typeof open>>;
const shows = (app: App, text: string) => app.until(`document.querySelector('${DIALOG}')?.innerText.includes(${JSON.stringify(text)})`, `"${text}"`);
const code = (app: App) => app.run<string[]>(`[...document.querySelectorAll('${DIALOG} pre')].map((e) => e.textContent)`);
const gone = (app: App) => app.until(`!document.querySelector('${DIALOG}')`, 'the end of the dialog');
/** With the mouse, in the middle of the control with this name. */
async function click(app: App, name: string) {
  const target = `[...document.querySelectorAll('button, label')].findLast((e) => (e.getAttribute('aria-label') ?? e.innerText).trim().startsWith(${JSON.stringify(name)}))`;
  await app.until(`(${target}) && !(${target}).disabled`, name);
  const { x, y } = await app.run<{ x: number; y: number }>(`(() => { const e = ${target}; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await app.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
}
const write = (app: App, text: string) => app.cdp.send('Input.insertText', { text });
const key = async (app: App, name: string) => {
  for (const type of ['keyDown', 'keyUp']) await app.cdp.send('Input.dispatchKeyEvent', { type, key: name, code: name, ...(name === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}), windowsVirtualKeyCode: { Escape: 27, Enter: 13, Tab: 9 }[name] });
};
const focus = (app: App) => app.run<string>(`document.activeElement.id.split('-').at(-1) || document.activeElement.innerText || document.activeElement.type`);

const folder = mkdtempSync(join(tmpdir(), 'occ-agent-setup-'));
try {
  // ── Mouse and keyboard ──
  const desk = await open('/', 1280, 800);
  await click(desk, 'Agents');
  await shows(desk, 'No keys yet.');
  await shows(desk, 'never asks for your Claude login');
  assert.equal(await focus(desk), 'New key');
  await key(desk, 'Enter');
  await shows(desk, 'What it may do');
  assert.equal(await focus(desk), 'name');
  assert(!await desk.run(`document.querySelector('${DIALOG}').innerText.includes('agent of the server')`), 'nothing that only an administrator can give');
  await write(desk, 'My laptop');
  assert.deepEqual(await desk.run(`[...document.querySelectorAll('${DIALOG} [type=checkbox]')].filter((e) => e.checked).length`), 2, 'read and suggest');
  // To let it decide by itself needs a second look.
  await click(desk, 'Approve by itself');
  await shows(desk, 'no longer asks you');
  await click(desk, 'Your password on this server');
  await write(desk, 'wrong password');
  assert.equal(await desk.run(`document.querySelector('${DIALOG} [type=submit]').disabled`), true);
  await desk.shoot(process.env.HH_SHOTS, 'agents-form');
  await click(desk, 'Approve by itself');
  await click(desk, 'Create key');
  await shows(desk, 'The password is wrong.');
  assert.equal((await listMachineKeys()).length, 0);
  await click(desk, 'Your password on this server');
  await write(desk, 'password of ana');
  await key(desk, 'Enter');
  await shows(desk, 'The key "My laptop" is ready');
  const [made] = await listMachineKeys();
  assert.deepEqual([made!.name, made!.scopes, made!.projectId], ['My laptop', ['read', 'propose'], undefined]);
  await click(desk, 'Linux');
  await desk.until(`document.querySelectorAll('${DIALOG} pre').length > 1`, 'the certificate'); // The page asks the server for it.
  const [trust, connect] = await code(desk) as [string, string];
  assert(connect.startsWith(`claude mcp add --transport http --scope user openchatcut-server ${origin}/api/headless/v1/mcp --header "Authorization: Bearer occ1.${made!.id}.`), connect);
  // The commands do what they say, in a home of their own.
  execFileSync('bash', ['-c', trust], { env: { HOME: folder, PATH: process.env.PATH!, SHELL: '/bin/bash' } });
  const stored = join(folder, '.openchatcut-server', `${new URL(origin).host.replace(':', '-')}.crt`);
  assert.equal(readFileSync(stored, 'utf8'), PEM);
  const inNewTerminal = execFileSync('bash', ['-c', 'source ~/.bashrc; printf %s "$NODE_EXTRA_CA_CERTS"'], { env: { HOME: folder, PATH: process.env.PATH! } });
  assert.equal(String(inNewTerminal), stored);
  await click(desk, 'Windows');
  assert.match((await code(desk))[0]!, /SetEnvironmentVariable\('NODE_EXTRA_CA_CERTS', "\$HOME\\\.openchatcut-server\\[\w.-]+\.crt", 'User'\)/);
  await click(desk, 'Codex');
  assert.match((await code(desk))[1]!, /^\[mcp_servers\.openchatcut-server\]\nurl = ".*"\nhttp_headers = \{ "Authorization" = "Bearer occ1\./);
  await click(desk, 'Cursor');
  assert.equal(JSON.parse((await code(desk))[1]!).mcpServers['openchatcut-server'].url, `${origin}/api/headless/v1/mcp`);
  await desk.shoot(process.env.HH_SHOTS, 'agents-setup');
  await key(desk, 'Escape');
  await shows(desk, 'is ready'); // It is shown only once, so this must not lose it.
  await click(desk, 'I have it, done');
  await shows(desk, 'Never used');
  assert(!await desk.run(`document.body.innerText.includes('occ1.')`));
  await desk.shoot(process.env.HH_SHOTS, 'agents-list');
  await click(desk, 'Revoke');
  await click(desk, 'Really revoke');
  await shows(desk, 'No keys yet.');
  assert((await listMachineKeys())[0]!.revokedAt);
  await key(desk, 'Escape');
  await gone(desk);

  // ── What an agent suggested ──
  await click(desk, 'Suggested edits (2)');
  await shows(desk, 'verify key');
  await click(desk, 'Show what it changes');
  await shows(desk, 'Title 1: 1 clip changed');
  await desk.shoot(process.env.HH_SHOTS, 'agents-suggestions');
  assert.equal(await desk.run(`[...document.querySelectorAll('${DIALOG} button')].filter((e) => e.innerText === 'Accept').length`), 1, 'not the one that is too old');
  await click(desk, 'Accept');
  await desk.until(`!document.querySelector('${DIALOG}').innerText.includes('Suggestion one')`, 'the accepted one goes');
  await click(desk, 'Reject');
  await shows(desk, 'Nothing is suggested right now');
  assert.deepEqual(asked, ['read_proposal', 'release_writer', 'approve_proposal', 'reject_proposal'], 'this window gives the project back first');

  // ── A controller ── With a certificate that everybody trusts, there is one step less.
  certificate = null;
  proposals = [];
  const pad = await open('/?ui=handheld', 1920, 1080, true);
  const hands = padHands(pad);
  await hands.choose('Agents');
  await hands.choose('New key', DIALOG);
  await shows(pad, 'What it may do');
  await pad.until(`document.querySelector('.hh-osk')`, 'the keyboard, as the form begins with the name');
  await hands.type('pad');
  await hands.closeKeyboard();
  await hands.choose('Edit directly', DIALOG);
  await hands.choose('30 days', DIALOG);
  await pad.shoot(process.env.HH_SHOTS, 'agents-pad-form');
  await hands.choose('Your password on this server', DIALOG);
  await write(pad, 'password of ana'); // The keyboard has a verify of its own.
  await hands.closeKeyboard();
  await hands.choose('Create key', DIALOG);
  await shows(pad, 'The key "pad" is ready');
  assert((await code(pad))[0]!.startsWith('claude mcp add'));
  await pad.shoot(process.env.HH_SHOTS, 'agents-pad-setup');
  await hands.back();
  await wait(300);
  await shows(pad, 'is ready');
  await hands.choose('I have it, done', DIALOG);
  await shows(pad, 'Never used');
  const last = (await listMachineKeys()).find(({ name }) => name === 'pad')!;
  assert.deepEqual([...last.scopes].sort(), ['edit', 'propose', 'read']);
  assert(Math.abs(last.expiresAt! - Date.now() - 30 * 86_400_000) < 3_600_000);
  await hands.back();
  await gone(pad);

  // ── Fingers ── on the smaller handheld
  const touch = await open('/?ui=handheld', 1280, 800);
  await touch.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const fingers = touchHands(touch);
  const small = () => touch.run<string[]>(`[...document.querySelectorAll('${DIALOG} :is(button, select, summary, label:has(input), input:not([type=checkbox]))')]
    .filter((e) => e.checkVisibility() && e.getBoundingClientRect().height < 43.5).map((e) => e.innerText || e.id)`);
  await fingers.choose('Agents');
  await shows(touch, 'Never used');
  assert.deepEqual(await small(), []);
  await fingers.choose('New key', DIALOG);
  await shows(touch, 'What it may do');
  assert.deepEqual(await small(), []);
  await fingers.choose('Upload media', DIALOG);
  await touch.shoot(process.env.HH_SHOTS, 'agents-touch-form');
  await fingers.choose('Cancel', DIALOG);
  await fingers.choose('Revoke', DIALOG);
  await fingers.choose('Really revoke', DIALOG);
  await shows(touch, 'No keys yet.');
} finally {
  rmSync(folder, { recursive: true, force: true });
  await browser.close({ silent: true });
  server.close();
  server.closeAllConnections();
}
console.log('agent-keys.browser.verify: ok');
process.exit();
