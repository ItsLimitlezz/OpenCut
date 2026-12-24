// The whole way: a server dies while it exports, its backup is restored on an empty machine where the footage has
// another name and place, and the service there finishes the same jobs with the same pictures.
import { OPERATOR_TOKEN, TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { API_PREFIX } from '../headless/contract.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { occ } from './test-occ.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { prebuildServeBundle } from '../../remotion/serve-bundle.mjs';

const backups = join(TEST_ROOT, 'backups');
const bundle = join(TEST_ROOT, 'bundle');
// The start-up check wants models that a fresh checkout does not have. It has its own tests.
const preload = join(TEST_ROOT, 'preload.mjs');
writeFileSync(preload, `
  import { registerHooks } from 'node:module';
  registerHooks({ load: (url, context, next) => url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context) });
`);

interface Machine { readonly env: NodeJS.ProcessEnv; readonly footage: string; readonly data: string }
function machine(name: string): Machine {
  const root = join(TEST_ROOT, name);
  const [data, footage] = [join(root, 'data'), join(root, 'footage')];
  mkdirSync(footage, { recursive: true });
  return {
    data, footage,
    env: {
      HOME: root, USERPROFILE: root, OPENCHATCUT_DATA_DIR: data, OPENCHATCUT_SETTINGS_FILE: join(data, 'settings.env'),
      AGENT_IMPORT_ROOTS: footage, CC_REMOTION_BUNDLE: bundle, CC_RENDER_TIMEOUT_MS: '120000',
    },
  };
}

type Child = ChildProcessByStdio<null, Readable, null>;
const services = new Set<Child>();
process.on('exit', () => services.forEach((service) => service.kill('SIGKILL')));

async function serve({ env }: Machine) {
  const service: Child = spawn(process.execPath, [
    '--import', import.meta.resolve('tsx'), '--import', preload, join(import.meta.dirname, '../../cli/main.ts'), 'serve', '--port', '0', '--json',
  ], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  services.add(service);
  let output = '';
  for await (const chunk of service.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.endsWith('}\n')) break;
  }
  const { origin } = JSON.parse(output) as { origin: string };
  const headers = { Authorization: `Bearer ${OPERATOR_TOKEN}`, 'Content-Type': 'application/json' };
  const call = async (name: string, args: object): Promise<any> => {
    const answer = await fetch(`${origin}${API_PREFIX}/${name}`, { method: 'POST', headers, body: JSON.stringify(args) });
    const body = await answer.json() as { result?: unknown };
    assert.equal(answer.status, 200, JSON.stringify(body));
    return body.result;
  };
  return {
    call,
    async finished(projectId: string, jobId: string): Promise<any> {
      for (;;) {
        const { job } = await call('get_job', { projectId, jobId, waitSeconds: 50 });
        if (job.status !== 'queued' && job.status !== 'running') return job;
      }
    },
    async download(projectId: string, artifactId: string): Promise<Buffer> {
      const answer = await fetch(`${origin}${API_PREFIX}/artifacts/${projectId}/${artifactId}`, { headers });
      assert.equal(answer.status, 200);
      return Buffer.from(await answer.arrayBuffer());
    },
    async end(signal: NodeJS.Signals) {
      service.kill(signal);
      await once(service, 'exit');
      services.delete(service);
    },
  };
}

/** The checksum of every decoded picture. */
function pictures(video: Buffer): string[] {
  const file = join(TEST_ROOT, 'decoded.mp4');
  writeFileSync(file, video);
  return execFileSync(ffmpegBin(), ['-v', 'error', '-i', file, '-map', '0:v', '-f', 'framemd5', '-'], { encoding: 'utf8' })
    .split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(',').at(-1)!.trim());
}

await prebuildServeBundle(bundle);
const before = machine('before');
execFileSync(ffmpegBin(), [
  '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
  '-c:v', 'libx264', '-c:a', 'aac', join(before.footage, 'take 1.mp4'),
]);
const first = await serve(before);
const { projectId, revision: empty } = await first.call('create_project', { name: 'Cut', width: 320, height: 180, fps: 30 });
const imported = await first.call('import_assets', { projectId, expectedRevision: empty, paths: [join(before.footage, 'take 1.mp4')] });
const { revision } = await first.call('apply_edit', { projectId, expectedRevision: imported.revision, edits: [
  { tool: 'edit_item', args: { adds: [{ type: 'video', assetId: imported.imported[0].id, sourceStartFrame: 30, sourceDurationInFrames: 45 }] } },
] });
const start = async (service: typeof first): Promise<string> => (await service.call('start_export', { projectId })).job.id;
const done = await first.finished(projectId, await start(first));
assert.equal(done.status, 'completed', JSON.stringify(done.error));
const video = await first.download(projectId, done.artifactId);
const cut = pictures(video);
assert.equal(cut.length, 45);
assert(new Set(cut).size > 40, 'the pictures differ from each other');

// The backup is made while these run and wait. Then the server is gone, and so is its library.
const waiting = [await start(first), await start(first), await start(first)];
const { result: backup } = await occ(['backup', 'create', '--to', backups], { env: before.env });
await first.end('SIGKILL');
rmSync(before.data, { recursive: true });
assert.deepEqual([backup.originals, backup.originalsStored, backup.missing], [1, 0, []]);

const after = machine('after');
mkdirSync(join(after.footage, 'archive'));
renameSync(join(before.footage, 'take 1.mp4'), join(after.footage, 'archive', 'A001.mp4'));
const { result: restored } = await occ(['backup', 'restore', '--from', backups], { env: after.env });
assert(restored.unfinishedJobs > 0, 'the exports were over before the backup');
assert.equal(restored.brokenOriginals.length, 1);
const { result: relinked } = await occ(['media', 'relink', after.footage, '--apply'], { env: after.env });
assert.deepEqual(relinked.found.map(({ path }: { path: string }) => path), [join(after.footage, 'archive', 'A001.mp4')]);

const second = await serve(after);
assert.equal((await second.call('read_timeline', { projectId })).revision, revision);
assert.equal(
  createHash('sha256').update(await second.download(projectId, done.artifactId)).digest('hex'),
  createHash('sha256').update(video).digest('hex'),
);
for (const id of waiting) {
  const job = await second.finished(projectId, id);
  assert.deepEqual([job.status, job.revision], ['completed', revision], JSON.stringify(job.error));
  assert.deepEqual(pictures(await second.download(projectId, job.artifactId)), cut);
}
const again = await second.finished(projectId, await start(second));
assert.deepEqual(pictures(await second.download(projectId, again.artifactId)), cut);
await second.end('SIGTERM');
// The restored exports have removed their links to the footage.
assert.deepEqual(readdirSync(join(after.data, 'media', 'uploads', 'export-references')), []);

console.log('recovery.verify: ok');
