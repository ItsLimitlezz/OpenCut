// Transcribe a recording through the installed service, with the image's own speech model, and
// check that each word is found where it is spoken. Run it without a network: nothing is downloaded.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpeg from 'ffmpeg-static';

const root = mkdtempSync(join(tmpdir(), 'occ-speech-'));
const inbox = join(root, 'import');
const cli = 'cli-dist/occ.mjs';
const env = { ...process.env, HOME: root, OPENCHATCUT_DATA_DIR: join(root, 'data'), AGENT_IMPORT_ROOTS: inbox };
for (const name of [
  'DISPLAY', 'WAYLAND_DISPLAY', 'MEDIA_DIR', 'OCC_URL', 'OCC_TOKEN_FILE', 'OPENCHATCUT_DEV_PROFILE_ID',
  'OPENCHATCUT_MCP_TOKEN', 'OPENCHATCUT_MCP_TOKEN_FILE', 'OPENCHATCUT_SETTINGS_FILE', 'OPENCHATCUT_GENERATION_JOB_STORE',
]) delete env[name];
const occ = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], {
  env, timeout: 120000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
}));

let server;
async function start() {
  server = spawn(process.execPath, [cli, 'serve', '--port', '0', '--json'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  const timeout = setTimeout(() => server.kill('SIGKILL'), 30000);
  try {
    for await (const chunk of server.stdout) {
      output += chunk;
      if (output.endsWith('}\n')) return new URL(JSON.parse(output).origin).port;
    }
    throw new Error('Server exited before readiness');
  } finally {
    clearTimeout(timeout);
  }
}

const FPS = 30;
/** Where the sound begins in the video, in seconds: the words must be that much later. */
const DELAY = 1.5;
try {
  mkdirSync(inbox);
  assert(occ('doctor').checks.find(({ name }) => name === 'speech').ok, 'the image has no speech model');
  const video = join(inbox, 'speech.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=black:s=320x180:r=${FPS}:d=14`,
    '-itsoffset', String(DELAY), '-i', 'server/speech/fixtures/jfk.wav',
    '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-c:a', 'aac', video]);

  env.OPENCHATCUT_PORT = await start();
  const { projectId, revision } = occ('remote', 'create_project', '--args', `{"name":"Speech","width":320,"height":180,"fps":${FPS}}`);
  const call = (name, args) => occ('remote', name, '--project', projectId, '--args', JSON.stringify(args));
  const { imported: [{ id: assetId }] } = call('import_assets', { expectedRevision: revision, paths: [video] });

  let { job } = call('start_transcription', { assetId });
  const deadline = Date.now() + 15 * 60_000;
  while (['queued', 'running'].includes(job.status)) {
    assert(Date.now() < deadline, 'the transcription takes too long');
    ({ job } = call('get_job', { jobId: job.id, waitSeconds: 55 }));
  }
  assert.equal(job.status, 'completed', JSON.stringify(job.error));

  // A clip placed after the transcription brings the words along.
  call('apply_edit', {
    expectedRevision: call('read_timeline', {}).revision,
    edits: [{ tool: 'edit_item', args: { adds: [{ type: 'video', assetId, startFrame: 0 }] } }],
  });
  // Seconds in the recording, each after a pause.
  for (const [query, spoken] of [['and so', 0.32], ['ask not', 3.27], ['ask what you can do', 8.16]]) {
    const { result } = call('inspect', { tool: 'find_transcript', args: { query } });
    assert.equal(result.matchCount, 1, `"${query}": ${JSON.stringify(result)}`);
    const [{ fromFrame }] = result.matches;
    const expected = (spoken + DELAY) * FPS;
    assert(Math.abs(fromFrame - expected) <= 0.25 * FPS, `"${query}" is at frame ${fromFrame}, expected about ${expected}`);
  }

  const closed = once(server, 'exit');
  server.kill('SIGTERM');
  assert.equal((await closed)[0], 0);
  console.log('Import, transcription and finding words at their frames passed.');
} finally {
  server?.kill('SIGKILL');
  rmSync(root, { recursive: true, force: true });
}
