// The built CLI. `occ remote` must work on a machine that has nothing but Node and
// occ.mjs; the other commands live in two more files with their own copies of errors.ts, and
// the service runs jobs in a fourth and large projects in a fifth.
import assert from 'node:assert/strict';
import { execFile, execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isBuiltin } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIR = mkdtempSync(join(tmpdir(), 'occ-bundle-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));
const HOME = join(DIR, 'home');
const ALONE = join(DIR, 'alone');
mkdirSync(HOME);
mkdirSync(ALONE);

execFileSync(process.execPath, [join(ROOT, 'scripts/build-cli.mjs'), join(DIR, 'cli-dist')]);
copyFileSync(join(DIR, 'cli-dist/occ.mjs'), join(ALONE, 'occ.mjs'));
// What a full installation has beside cli-dist.
for (const folder of ['node_modules', 'public']) symlinkSync(join(ROOT, folder), join(DIR, folder), 'junction');

interface Outcome {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function occ(folder: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--no-deprecation', join(folder, 'occ.mjs'), ...args], {
      cwd: folder,
      env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, ...env },
      timeout: 60_000,
    }, (error, stdout, stderr) => resolve({ status: error ? Number(error.code) : 0, stdout, stderr }));
  });
}
const alone = (args: readonly string[], env?: NodeJS.ProcessEnv) => occ(ALONE, args, env);
const full = (...args: string[]) => occ(join(DIR, 'cli-dist'), args);

// Also covers imports that only run in rare cases.
const { metafile } = await build({
  entryPoints: [join(ALONE, 'occ.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  external: ['./occ-local.mjs', './occ-library.mjs'],
  outdir: ALONE,
  write: false,
  metafile: true,
});
const imports = Object.values(metafile.outputs).flatMap((output) => output.imports.map(({ path }) => path));
assert.deepEqual(imports.filter((path) => !isBuiltin(path)).sort(), ['./occ-library.mjs', './occ-local.mjs']);

// An update of the server runs these while nobody can work, so they must not load what draws, renders or talks to a model.
const libraryCommands = readFileSync(join(DIR, 'cli-dist/occ-library.mjs'), 'utf8');
assert.doesNotMatch(libraryCommands, /^import .* from "(?:ai|@ai-sdk\/|@remotion\/|@modelcontextprotocol\/|@babel\/|@e2b\/|three|mediabunny)/m);

const TOKEN = 'occ1.verify.secret-token';
writeFileSync(join(DIR, 'machine.token'), TOKEN);
const service = createServer(async (req, res) => {
  assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
  const result = { url: req.url, args: await json(req) };
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
}).listen(0, '127.0.0.1');
await once(service, 'listening');
const REMOTE = {
  OCC_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
  OCC_TOKEN_FILE: join(DIR, 'machine.token'),
};

const library = join(DIR, 'library');
const [called, noKey, noKeyPlain, needsMore, needsMoreJson, help, projects, where, keys, misused, misusedJson] = await Promise.all([
  alone(['remote', 'read_timeline', '--project', 'p1'], REMOTE),
  alone(['remote', 'list_projects', '--json']),
  alone(['remote', 'list_projects', '--json=false']),
  alone(['project', 'list']),
  alone(['project', 'list', '--json']),
  alone(['--help']),
  full('project', 'list', '--json'),
  full('where', '--json', '--data-dir', library),
  full('key', 'list', '--json'),
  full('project', 'list', '--wat'),
  full('project', 'list', '--wat', '--json'),
]);
service.close();

assert.equal(called.status, 0, called.stderr);
assert.deepEqual(JSON.parse(called.stdout), { url: '/api/headless/v1/read_timeline', args: { projectId: 'p1' } });
assert.equal(noKey.status, 4, noKey.stderr);
assert.equal(`${JSON.parse(noKey.stderr).error.message}\n`, noKeyPlain.stderr, '--json=false means text');
assert.equal(help.status, 0, help.stderr);

assert.equal(needsMore.status, 1);
assert.match(needsMore.stderr, /needs the full CTD Edit Studio installation.*`occ remote` works without it/);
assert.doesNotMatch(needsMore.stderr, /unexpected failure|\n\s+at /);
assert.match(JSON.parse(needsMoreJson.stderr).error.message, /full CTD Edit Studio installation/);

for (const outcome of [projects, where, keys]) assert.equal(outcome.status, 0, outcome.stderr);
assert.deepEqual(JSON.parse(projects.stdout), []);
assert.deepEqual(JSON.parse(keys.stdout), []);
assert.equal(JSON.parse(where.stdout).rootDir, library, '--data-dir applies before the library is opened');

assert.equal(misused.status, 2);
assert.equal(misused.stderr, 'unknown flag --wat\nRun `occ --help` for usage.\n');
assert.equal(misusedJson.status, 2);
assert.deepEqual(JSON.parse(misusedJson.stderr), { error: { code: 'invalid_request', message: 'unknown flag --wat' } });

// The worker does nothing for a service of another build, and knows the kinds of jobs that its own has.
const buildOf = (file: string) => /BUILD_ID = "([\w-]+)"/.exec(readFileSync(join(DIR, 'cli-dist', file), 'utf8'))?.[1];
const buildId = buildOf('occ-local.mjs');
assert(buildId);
assert.equal(buildOf('job-worker.mjs'), buildId);
const inputPath = join(DIR, 'input.json');
writeFileSync(inputPath, JSON.stringify({ input: { project: { timelines: [] }, timelineId: 'none' } }));
for (const [build, expected] of [['older', /another build/], [buildId, /TimelineState/]] as const) {
  const folder = mkdtempSync(join(DIR, 'attempt-'));
  const worker = fork(join(DIR, 'cli-dist/job-worker.mjs'), [], {
    cwd: DIR, execArgv: [], env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, OPENCHATCUT_DATA_DIR: library },
  });
  worker.send({ kind: 'export', inputPath, folder, tempDir: folder, buildId: build });
  assert.deepEqual(await once(worker, 'exit'), [0, null]);
  assert.match(JSON.parse(readFileSync(join(folder, 'result.json'), 'utf8')).error.message, expected);
}

// So does the thread for large projects.
for (const [build, expected] of [['older', 'unavailable'], [buildId, 'not_found']]) {
  const thread = new Worker(join(DIR, 'cli-dist/document-worker.mjs'), {
    workerData: build, env: { PATH: process.env.PATH, HOME, USERPROFILE: HOME, OPENCHATCUT_DATA_DIR: library },
  });
  thread.postMessage({ id: 1, task: 'open', args: { projectId: 'none' } });
  const [reply] = await once(thread, 'message');
  assert.equal(reply.error.api.code, expected);
  await thread.terminate();
}

console.log('bundle.verify: ok');
