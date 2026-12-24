// Work through the installed service the way a second machine does: one copied
// file, one machine key, and the service's Unix socket behind a local TCP port.
// Run in a one-off container so the renderer cannot relink a running server's bundle.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import ffprobe from '@ffprobe-installer/ffprobe';

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), 'occ-remote-'));
const inbox = join(root, 'import');
const clientHome = join(root, 'client');
const cli = 'cli-dist/occ.mjs';
const serverEnv = {
  ...process.env, HOME: root, OPENCHATCUT_DATA_DIR: join(root, 'data'), AGENT_IMPORT_ROOTS: inbox,
};
for (const name of [
  'DISPLAY', 'WAYLAND_DISPLAY', 'MEDIA_DIR', 'OPENCHATCUT_DEV_PROFILE_ID', 'OPENCHATCUT_MCP_TOKEN',
  'OPENCHATCUT_MCP_TOKEN_FILE', 'OPENCHATCUT_SETTINGS_FILE', 'OPENCHATCUT_GENERATION_JOB_STORE',
]) delete serverEnv[name];

let server;
async function start() {
  server = spawn(process.execPath, [cli, 'serve', '--port', '0', '--socket', join(root, 'occ.sock'), '--json'], {
    env: serverEnv, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  const timeout = setTimeout(() => server.kill('SIGKILL'), 30000);
  try {
    for await (const chunk of server.stdout) {
      output += chunk;
      if (output.endsWith('}\n')) return JSON.parse(output).socket;
    }
    throw new Error('Server exited before readiness');
  } finally {
    clearTimeout(timeout);
  }
}
async function stop() {
  const closed = once(server, 'exit');
  const timer = setTimeout(() => server.kill('SIGKILL'), 10000);
  server.kill('SIGTERM');
  const [code] = await closed;
  clearTimeout(timer);
  assert.equal(code, 0);
}

/** A clip whose middle 36 frames have the color; its first and last 18 are black. */
function writeClip(path, color) {
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=320x180:r=24,drawbox=c=${color}:t=fill:enable='between(n,18,53)'`,
    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '3', '-c:v', 'libx264', '-c:a', 'aac', path]);
}

let forward;
try {
  mkdirSync(inbox);
  mkdirSync(clientHome);
  const serverFile = join(inbox, 'source.mp4');
  const clientFile = join(clientHome, 'insert.mp4');
  writeClip(serverFile, 'red');
  writeClip(clientFile, 'blue');

  const socket = await start();
  // What `ssh -L 127.0.0.1:<port>:<socket>` does for a real second machine.
  forward = createServer((client) => {
    const upstream = connect(socket);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  forward.listen(0, '127.0.0.1');
  await once(forward, 'listening');

  const { key, token } = JSON.parse(execFileSync(process.execPath, [
    cli, 'key', 'create', 'smoke', '--scopes', 'read,create,import,upload,edit,export', '--json',
  ], { env: serverEnv, encoding: 'utf8' }));
  const tokenFile = join(clientHome, 'token');
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  copyFileSync(cli, join(clientHome, 'occ.mjs'));

  // Never the synchronous calls here: this process also forwards the connections.
  const remote = async (...args) => JSON.parse((await run(process.execPath, ['occ.mjs', 'remote', ...args], {
    cwd: clientHome,
    env: { HOME: clientHome, OCC_URL: `http://127.0.0.1:${forward.address().port}`, OCC_TOKEN_FILE: tokenFile },
    timeout: 120000,
  })).stdout);

  const { projectId, revision } = await remote('create_project', '--args', '{"name":"Remote","width":320,"height":180,"fps":24}');
  const inProject = ['--project', projectId];
  const call = (name, args) => remote(name, ...inProject, '--args', JSON.stringify(args), '--json');
  const fromServer = await call('import_assets', { expectedRevision: revision, paths: [serverFile] });
  const { id: uploadId } = await remote('upload', clientFile, ...inProject);
  const fromClient = await call('import_upload', { uploadId, expectedRevision: fromServer.revision });

  const before = await remote('read_timeline', ...inProject);
  assert.equal(before.revision, fromClient.revision);
  const middle = { sourceStartFrame: 18, sourceDurationInFrames: 36 };
  const edit = {
    expectedRevision: before.revision,
    edits: [{ tool: 'edit_item', args: { adds: [
      { type: 'video', assetId: fromServer.imported[0].id, startFrame: 0, ...middle },
      { type: 'video', assetId: fromClient.imported[0].id, startFrame: 36, ...middle },
    ] } }],
  };
  const applied = await call('apply_edit', edit);
  const cut = await remote('read_timeline', ...inProject);
  assert.equal(cut.revision, applied.revision);
  assert.equal(cut.items.length, 2);
  await assert.rejects(call('apply_edit', edit), (error) => {
    assert.equal(error.code, 3);
    assert.equal(JSON.parse(error.stderr).error.code, 'stale_revision');
    return true;
  });
  assert.deepEqual(await remote('read_timeline', ...inProject), cut);

  const { job } = await call('start_export', { expectedRevision: cut.revision });
  const { artifactId } = await remote('wait', job.id, ...inProject);
  const output = join(clientHome, 'cut.mp4');
  await remote('download', artifactId, ...inProject, '--out', output);
  const { streams } = JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_streams', '-of', 'json', output]));
  assert.equal(streams.find(s => s.codec_type === 'video').nb_frames, '72');
  assert(streams.some(s => s.codec_type === 'audio'));
  // Both sources have black handles, so only their middles in the right order
  // start red and end blue. Decoding every frame also finds a damaged file.
  const pixels = execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', output,
    '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  const [red, green, blue] = pixels;
  assert(red > 180 && green < 60 && blue < 60, 'expected the red server file first');
  const [lastRed, lastGreen, lastBlue] = pixels.subarray(-3);
  assert(lastBlue > 180 && lastRed < 60 && lastGreen < 60, 'expected the blue upload last');

  // Everybody else gets this font from Google. An image without it refuses to draw the title.
  const editItem = async (args) => call('apply_edit', {
    expectedRevision: (await remote('read_timeline', ...inProject)).revision, edits: [{ tool: 'edit_item', args }],
  });
  await editItem({ adds: [{ type: 'text', text: 'Title', fromFrame: 0 }] });
  const { items } = await remote('read_timeline', ...inProject);
  await editItem({ updates: [{ type: 'text', itemId: items.find(({ kind }) => kind === 'text').id, props: { fontFamily: 'Bowlby One' } }] });
  await remote('render_frames', ...inProject, '--out', clientHome, '--args', '{"frames":[0]}');

  execFileSync(process.execPath, [cli, 'key', 'revoke', key.id], { env: serverEnv, stdio: 'ignore' });
  await assert.rejects(remote('list_projects'), { code: 4 });
  await stop();
  console.log('Remote import, upload, edit, stale edit, export, download and revocation passed.');
} finally {
  server?.kill('SIGKILL');
  forward?.close();
  rmSync(root, { recursive: true, force: true });
}
