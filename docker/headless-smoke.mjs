// Exercise the installed CLI and real MCP service with a disposable library.
// Run in a one-off container so the renderer cannot relink a running server's bundle.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import ffmpeg from 'ffmpeg-static';
import ffprobe from '@ffprobe-installer/ffprobe';

const root = mkdtempSync(join(tmpdir(), 'occ-headless-'));
const inbox = join(root, 'import');
const secret = join(root, 'token');
const token = randomBytes(32).toString('base64url');
const cli = 'cli-dist/occ.mjs';
const env = {
  ...process.env, HOME: root, OPENCHATCUT_DATA_DIR: join(root, 'data'),
  OPENCHATCUT_MCP_TOKEN_FILE: secret, AGENT_IMPORT_ROOTS: inbox,
};
for (const name of [
  'DISPLAY', 'WAYLAND_DISPLAY', 'MEDIA_DIR', 'OPENCHATCUT_DEV_PROFILE_ID',
  'OPENCHATCUT_MCP_TOKEN', 'OPENCHATCUT_SETTINGS_FILE', 'OPENCHATCUT_GENERATION_JOB_STORE',
]) delete env[name];
const occ = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
  env, timeout: 120000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
}));
let server;
async function start() {
  server = spawn(process.execPath, [cli, 'serve', '--port', '0', '--json'], {
    env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  const timeout = setTimeout(() => server.kill('SIGKILL'), 30000);
  try {
    for await (const chunk of server.stdout) {
      output += chunk;
      if (output.endsWith('}\n')) return JSON.parse(output).origin;
    }
    throw new Error('Server exited before readiness');
  } finally {
    clearTimeout(timeout);
  }
}
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const closed = once(server, 'exit');
  const timer = setTimeout(() => server.kill('SIGKILL'), 10000);
  server.kill('SIGTERM');
  const [code] = await closed;
  clearTimeout(timer);
  assert.equal(code, 0);
}

try {
  mkdirSync(inbox);
  writeFileSync(secret, token + '\n', { mode: 0o600 });
  const input = join(inbox, 'source.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', "color=black:s=320x180:r=24,drawbox=c=red:t=fill:enable='between(n,18,53)'",
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', input]);

  copyFileSync(input, join(root, 'outside.mp4'));
  const origin = await start();
  const url = new URL('/api/external-mcp/mcp', origin);
  assert.equal((await fetch(origin + '/healthz')).status, 200);
  assert.equal((await fetch(origin + '/readyz')).status, 200);
  assert.equal((await fetch(origin + '/')).status, 404);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const headers = { authorization: 'Bearer ' + token };
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://example.org' } })).status, 403);
  const client = new Client({ name: 'headless-smoke', version: '1' });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  await client.connect(transport);
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
    assert(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const { id: projectId } = await call('create_project', { name: 'Headless', compositionWidth: 320, compositionHeight: 180, fps: 24 });
  assert.equal((await call('target_project', { projectId })).bindingMode, 'offline');
  const { editSessionId } = await call('begin_edit_session', { approvalMode: 'auto' });
  const blocked = await client.callTool({ name: 'import_assets', arguments: { editSessionId, paths: [join(root, 'outside.mp4')] } });
  assert(blocked.isError || !blocked.structuredContent.ok);
  const media = await call('import_assets', { editSessionId, paths: [input] });
  await call('edit_item', { editSessionId, adds: [
    { type: 'video', assetId: media.imported[0].id, sourceStartFrame: 18, sourceDurationInFrames: 36 },
  ] });
  assert.equal((await call('review_edit_session', { editSessionId, summary: 'Keep the middle half' })).status, 'applied');
  await transport.terminateSession();
  await client.close();
  await stop();
  await start();
  assert.equal(occ('project', 'list')[0].id, projectId);

  const output = join(root, 'review.mp4');
  const render = occ('render', projectId, '--out', output, '--quiet');
  assert.equal(render.frames, 36);
  const { streams } = JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_streams', '-of', 'json', output]));
  assert.equal(streams.find(s => s.codec_type === 'video').nb_frames, '36');
  assert(streams.some(s => s.codec_type === 'audio'));
  execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', output, '-f', 'null', '-']);
  // The source has black handles. A cut starting at frame zero or an empty
  // render would have a black first frame even if the duration were correct.
  const [red, green, blue] = execFileSync(ffmpeg, ['-v', 'error', '-i', output,
    '-frames:v', '1', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  assert(red > 180 && green < 60 && blue < 60, 'expected the middle red segment');
  console.log('Headless import, edit, restart and A/V render passed.');
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
}
