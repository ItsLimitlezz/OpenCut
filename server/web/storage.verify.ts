// Settings moves the library of a server into an approved folder, with the real `occ serve` and somebody who starts
// it again, as Docker does. Whatever kills the move, each start finds one whole library. Nothing opens an empty one
// while a disk is away, and nothing goes to a disk of another machine.
import { MEDIA_ROOT, TEST_ROOT, writeWav } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { MOVE_PARAM, SERVER_STORAGE_PATH, type ServerStorageChange, USER_HEADER } from '../../shared/hosted-editor.ts';
import { API_PREFIX } from '../headless/contract.ts';
import { checkPlace, disksOf, isNetworkDisk } from '../library-move/places.ts';
import { type LibraryMove, MoveError } from '../library-move/plan.ts';
import { openMovingServer } from './moving.ts';
import { RESTART_EXIT_CODE } from './storage.ts';
import { approveForTest } from './test-folders.ts';
import { DIST } from './test-web.ts';

const MAIN = join(import.meta.dirname, '../../cli/main.ts');
const OWN = join(TEST_ROOT, 'home/.openchatcut');
const NOTE = join(OWN, 'pending-move.json');
const DATABASE = 'project-store-v1.sqlite3';
const { Disk } = approveForTest({ Disk: 'write', Films: 'read' }) as { Disk: string };
mkdirSync(join(Disk, 'Videos'));

const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address() as AddressInfo;
probe.close();
const ORIGIN = `http://127.0.0.1:${port}`;

// `occ doctor` looks for what only exports need. One start in this verify is killed at a chosen moment, and one
// service takes its time to write down that it is to move.
const PRELOAD = join(TEST_ROOT, 'preload.mjs');
writeFileSync(PRELOAD, `
  import fs from 'node:fs/promises';
  import { registerHooks, syncBuiltinESMExports } from 'node:module';
  registerHooks({ load: (url, context, next) => (url.includes('/cli/commands/doctor.ts')
    ? { format: 'module', shortCircuit: true, source: 'export const checkRuntime = async () => []; export const runDoctorCommand = 0;' }
    : next(url, context)) });
  if (process.env.KILL_AT && process.argv.includes('finish-move')) {
    let left = Number(process.env.KILL_AT);
    for (const name of ['rename', 'copyFile']) {
      const real = fs[name];
      fs[name] = async (...args) => {
        left -= 1;
        if (!left) process.kill(process.pid, 'SIGKILL');
        return real(...args);
      };
    }
    syncBuiltinESMExports();
  }
  if (process.env.SLOW_NOTE) {
    const { rename } = fs;
    fs.rename = async (from, to) => {
      if (String(to).endsWith('pending-move.json')) await new Promise((resolve) => setTimeout(resolve, 2000));
      return rename(from, to);
    };
    syncBuiltinESMExports();
  }
`);

const { OPENCHATCUT_DATA_DIR: _, OPENCHATCUT_MCP_TOKEN: _token, ...rest } = process.env;
const env = {
  ...rest, HOME: join(TEST_ROOT, 'home'), OPENCHATCUT_DEFAULT_DATA_DIR: OWN, OPENCHATCUT_SETTINGS_FILE: join(OWN, 'settings.env'),
  NODE_OPTIONS: `--import ${PRELOAD}`,
};
const children = new Set<ChildProcess>();
process.on('exit', () => children.forEach((child) => child.kill('SIGKILL')));

function start(args: readonly string[], extra: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, ['--import', 'tsx', MAIN, ...args], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
async function occ(args: readonly string[], extra?: NodeJS.ProcessEnv) {
  const child = start(args, extra);
  const [out, err, [status]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'exit')]);
  return { out, err, status: status as number | null };
}
const SERVE = ['serve', '--port', '0', '--json', '--web-dir', DIST, '--web-origin', ORIGIN, '--web-port', String(port)];
async function serve(extra?: NodeJS.ProcessEnv) {
  const child = start(SERVE, extra);
  const log = text(child.stderr);
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(async () => assert.fail(`the service did not start: ${await log}`))]);
  return { log, ended: once(child, 'exit'), stop: async () => { child.kill('SIGTERM'); await once(child, 'exit'); } };
}

// ── a server with a project and a file ────────────────────────────────────────

let running = await serve();
const { link } = JSON.parse((await occ(['user', 'add', 'ana', '--admin', '--web-origin', ORIGIN, '--json'])).out) as { link: string };
const [, login, code] = /#(.+)\.([\w-]+)$/.exec(link)!;
const invited = await fetch(`${ORIGIN}/invite`, {
  method: 'POST', redirect: 'manual', headers: { origin: ORIGIN }, body: new URLSearchParams({ code: code!, password: 'a long enough password' }),
});
assert.equal(invited.status, 303, `${login} cannot log in`);
const cookie = invited.headers.getSetCookie()[0]!.split(';')[0]!;
const user = /"id":"([^"]+)"/.exec((await (await fetch(ORIGIN, { headers: { cookie } })).text()).replaceAll('&quot;', '"'))![1]!;
const ask = async (path: string, body?: object, signal?: AbortSignal) => {
  const response = await fetch(ORIGIN + path, {
    signal, headers: { cookie, origin: ORIGIN, [USER_HEADER]: user, ...(body && { 'content-type': 'application/json' }) },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() as any };
};
const call = async (name: string, args: object) => (await ask(`${API_PREFIX}/${name}`, args)).json.result;
const storage = async () => (await ask(SERVER_STORAGE_PATH)).json;
const project = await call('create_project', { name: 'Holiday' });
const media = (root: string) => join(root, 'media/uploads');
writeWav(join(media(OWN), 'voice.wav'));
writeFileSync(join(OWN, 'headless/kept.txt'), 'part of the library');
mkdirSync(join(OWN, 'plugins'), { recursive: true });
writeFileSync(join(OWN, 'plugins/look.json'), '{}');

/** The whole library is there: the project, the person and the file. */
async function isWhole(message: string): Promise<void> {
  const projects = await call('list_projects', {});
  assert.deepEqual(projects?.projects.map(({ id }: { id: string }) => id), [project.projectId ?? project.id], message);
  const file = await fetch(`${ORIGIN}/media/uploads/voice.wav`, { headers: { cookie } });
  assert.equal((await file.arrayBuffer()).byteLength, 8044, message);
}
const libraryOf = async () => JSON.parse((await occ(['where', '--json'])).out) as { rootDir: string; mediaDir: string; libraryFormat: number | null; isMoving: boolean };
const aside = (root: string) => readdirSync(root).filter((name) => name.startsWith('moved-'));

await isWhole('before anything moved');
assert.deepEqual({ ...await storage(), freeBytes: null }, { projects: null, media: null, fixed: false, freeBytes: null, jobs: 0, error: null });

// ── what is refused before anything happens ──────────────────────────────────

const move = (change: Partial<ServerStorageChange>) => ask(SERVER_STORAGE_PATH, { projects: null, media: null, ...change });
for (const [change, status, reason] of [
  [{ projects: { folder: 'Films', path: '' } }, 403, undefined], // Approved for reading only.
  [{ projects: { folder: 'Elsewhere', path: '' } }, 404, undefined],
  [{ projects: { folder: 'Disk', path: '..' } }, 400, undefined],
  [{ projects: { folder: 'Disk', path: 'missing' } }, 404, undefined],
  [{ projects: { folder: 'Disk', path: 'Videos' }, media: { folder: 'Disk', path: 'Videos/CTD Edit Studio' } }, 404, undefined],
  [{ projects: '/etc' as never }, 400, undefined],
  [{}, 400, undefined], // Everything is there already.
] as const) {
  const answer = await move(change);
  assert.deepEqual([answer.status, answer.json.reason], [status, reason], JSON.stringify(change));
  assert(!JSON.stringify(answer.json).includes(TEST_ROOT), 'an answer says where the folder is');
}
mkdirSync(join(Disk, 'Used/CTD Edit Studio/headless/jobs'), { recursive: true });
assert.deepEqual((await move({ projects: { folder: 'Disk', path: 'Used' } })).json.reason, 'occupied');
assert(!existsSync(NOTE));

const before = { root: OWN, media: media(OWN) };
const inFolder = (root: string) => ({ root, media: media(root) });
const reasonOf = (work: Promise<void>) => work.then(() => 'none', (error: unknown) => (error instanceof MoveError ? error.reason : String(error)));
const NFS = async () => 0x6969;
assert.equal(await reasonOf(checkPlace(before, inFolder(join(Disk, 'Videos/CTD Edit Studio')), NFS)), 'network-disk');
assert.equal(await reasonOf(checkPlace(before, { root: OWN, media: join(Disk, 'Videos/CTD Edit Studio media') }, NFS)), 'none', 'media may be on a NAS');
assert.equal(await reasonOf(checkPlace(before, inFolder(join(OWN, 'media/CTD Edit Studio')))), 'occupied');
const { seedKeystore } = await import('../keystore.ts');
seedKeystore({ AGENT_IMPORT_ROOTS: MEDIA_ROOT });
assert.equal(await reasonOf(checkPlace(before, inFolder(join(MEDIA_ROOT, 'CTD Edit Studio')))), 'import-folder');
assert.deepEqual([0xff534d42 | 0, 0xfe534d42, 0x65735546, 0xef53, 0x9123683e].map(isNetworkDisk), [true, true, true, false, false], 'CIFS with a sign, SMB2, FUSE, ext4, Btrfs');
if (process.platform === 'linux') assert.deepEqual(await disksOf({ root: '/proc/self', media: '/a new folder' }), { root: '/proc', media: '/' });

// ── the move ─────────────────────────────────────────────────────────────────

/** As Docker: whenever the service ends, it starts again. */
async function moveTo(change: Partial<ServerStorageChange>): Promise<string> {
  const { status, json } = await move(change);
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(await running.ended, [RESTART_EXIT_CODE, null], await running.log);
  return json.move as string;
}

const VIDEOS = join(Disk, 'Videos/CTD Edit Studio');
await moveTo({ projects: { folder: 'Disk', path: 'Videos' } });
assert((await libraryOf()).isMoving, 'an upgrade must be able to see it');
const early = await occ(['project', 'list']);
assert.equal(early.status, 1);
assert.match(early.err, /being moved/);
running = await serve();
await isWhole('after the move');
assert(!existsSync(NOTE));
assert.deepEqual({ ...await storage(), freeBytes: null }, { projects: { folder: 'Disk', path: 'Videos' }, media: null, fixed: false, freeBytes: null, jobs: 0, error: null });
assert.deepEqual({ ...await libraryOf(), keystorePath: undefined }, {
  ...await libraryOf(), rootDir: VIDEOS, mediaDir: media(VIDEOS), libraryFormat: 1, isMoving: false, keystorePath: undefined,
});
assert.equal(readFileSync(join(VIDEOS, 'headless/kept.txt'), 'utf8'), 'part of the library');
assert.equal(statSync(join(VIDEOS, 'project-store-auth-v1')).mode & 0o077, 0, 'nobody else may read who has an account');
assert.deepEqual(readdirSync(join(Disk, 'Videos')), ['CTD Edit Studio'], 'something is left over');
// The old one is kept, and what was there cannot be taken for a library, not even by an older version.
const [kept] = aside(OWN);
assert(existsSync(join(OWN, kept!, DATABASE)) && existsSync(join(OWN, kept!, 'media/uploads/voice.wav')));
assert(existsSync(join(OWN, 'mcp-token')), 'the token of the operator does not move');
const sealed = await occ(['project', 'list', '--data-dir', OWN]);
assert.equal(sealed.status, 1);
assert.match(sealed.err, /moved to another one/);
assert.match((await occ(['project', 'list', '--data-dir', join(OWN, kept!)])).out, /Holiday/, 'the old one works');

// A backup is of the library that is used, and an operator's own setting counts more than Settings.
const backups = join(TEST_ROOT, 'backups');
assert.equal((await occ(['backup', 'create', '--to', backups, '--json'])).status, 0);
assert.equal((await occ(['backup', 'verify', '--from', backups])).status, 0);

// ── a disk that is away ──────────────────────────────────────────────────────

await running.stop();
renameSync(VIDEOS, `${VIDEOS}.away`);
for (const command of [SERVE, ['project', 'list'], ['user', 'list'], ['backup', 'create', '--to', backups]]) {
  const { status, err } = await occ(command);
  assert.equal(status, 1, command.join(' '));
  assert.match(err, /should be in .*nothing is there/, command.join(' '));
}
assert(!existsSync(VIDEOS), 'an empty library was made');
renameSync(`${VIDEOS}.away`, VIDEOS);
running = await serve();
await isWhole('once the disk is back');

// ── a start without the service ──────────────────────────────────────────────

/** Where every process looks, and what is there. */
function lookAt(): { root: string; media: string } {
  const pointer = JSON.parse(readFileSync(join(OWN, 'data-dir.json'), 'utf8')) as { dataDir: string | null; mediaDir?: string };
  const root = pointer.dataDir ?? OWN;
  const place = { root, media: pointer.mediaDir ?? media(root) };
  const db = new DatabaseSync(join(root, DATABASE), { readOnly: true });
  const { v } = db.prepare("SELECT v FROM kv WHERE k = 'projects'").get() as { v: string };
  db.close();
  assert.match(v, /Holiday/);
  assert(existsSync(join(place.media, 'voice.wav')) && existsSync(join(root, 'headless/kept.txt')) && existsSync(join(root, 'project-store-auth-v1/accounts.sqlite')));
  return place;
}
// As in the container, where every command is a file of its own. That also starts sooner.
const BUILD = join(import.meta.dirname, '../../node_modules/.cache', `occ-storage-verify-${process.pid}`);
process.on('exit', () => rmSync(BUILD, { recursive: true, force: true }));
assert.equal((await once(spawn(process.execPath, [join(import.meta.dirname, '../../scripts/build-cli.mjs'), BUILD], { stdio: 'ignore' }), 'exit'))[0], 0);
const finish = async (extra: NodeJS.ProcessEnv = {}) => {
  const child = spawn(process.execPath, [join(BUILD, 'occ.mjs'), 'finish-move'], { env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  const [err, [status]] = await Promise.all([text(child.stderr), once(child, 'exit')]);
  return { err, status: status as number | null };
};
/** The next start finds this wish. Returns how that ended, and why the library stays if it does. */
async function startWith(wish: Pick<LibraryMove, 'before' | 'after'> & Partial<LibraryMove>) {
  writeFileSync(NOTE, JSON.stringify({ version: 1, id: randomUUID(), createdAt: Date.now(), state: 'queued', attempts: 0, ...wish }));
  const { status } = await finish();
  const left = existsSync(NOTE) ? JSON.parse(readFileSync(NOTE, 'utf8')) as LibraryMove : undefined;
  rmSync(NOTE, { force: true });
  return { status, state: left?.state, error: left?.error };
}
const stays = { status: 0, state: 'failed', error: 'unreachable' };

// ── only the media, and then everything back ─────────────────────────────────

const NAS = join(Disk, 'CTD Edit Studio media');
await moveTo({ projects: { folder: 'Disk', path: 'Videos' }, media: { folder: 'Disk', path: '' } });
running = await serve();
await isWhole('with the media on their own');
assert.deepEqual([(await libraryOf()).rootDir, (await libraryOf()).mediaDir, readdirSync(NAS)], [VIDEOS, NAS, ['voice.wav']]);
assert.deepEqual((await storage()).media, { folder: 'Disk', path: '' });
await running.stop();
renameSync(NAS, `${NAS}.away`);
assert.match((await occ(SERVE)).err, /media .* should be in .*nothing is there/);
// Neither does somebody who looks for the reason make an empty folder, nor does the library move without its media.
const doctor = spawn(process.execPath, [join(BUILD, 'occ.mjs'), 'doctor', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
const [found] = await Promise.all([text(doctor.stdout), once(doctor, 'exit')]);
assert.equal(JSON.parse(found).checks.find(({ name }: { name: string }) => name === 'storage').ok, false);
assert(!existsSync(NAS), 'occ doctor made an empty folder');
assert.deepEqual(await startWith({ before: { root: VIDEOS, media: NAS }, after: before }), stays);
renameSync(`${NAS}.away`, NAS);
running = await serve();

// ── killed at every step, again and again ────────────────────────────────────

await running.stop();
const places = [{ root: VIDEOS, media: NAS }, before];
let steps = 0;
for (let wasKilled = true; wasKilled; steps += 1) {
  const [from, to] = [places[steps % 2]!, places[(steps + 1) % 2]!];
  writeFileSync(NOTE, JSON.stringify({ version: 1, id: randomUUID(), createdAt: Date.now() + steps * 1000, state: 'queued', attempts: 0, before: from, after: to }));
  const { status, err } = await finish({ KILL_AT: String(steps + 1) });
  wasKilled = status === null;
  if (!wasKilled) assert.equal(status, 0, err);
  lookAt(); // Whole, in the old folder or the new one.
  assert.equal((await finish()).status, 0);
  assert.deepEqual(lookAt(), to, `after ${steps} steps`);
  assert(!existsSync(NOTE));
  for (const folder of [OWN, Disk, join(Disk, 'Videos'), VIDEOS, join(OWN, 'media')].filter(existsSync)) {
    assert.deepEqual(readdirSync(folder).filter((name) => /^\.|\.tmp$/.test(name)), [], `left over in ${folder} after ${steps} steps`);
  }
}
assert(steps > 12, `only ${steps} steps`);
running = await serve();
await isWhole('after all that');
if ((await storage()).projects) {
  await moveTo({});
  running = await serve();
}
assert.deepEqual((await storage()).projects, null);

// ── a move that cannot be done ───────────────────────────────────────────────

const OTHER = join(Disk, 'Other');
mkdirSync(OTHER);
const there = inFolder(join(OTHER, 'CTD Edit Studio'));
await running.stop();
// Everything was copied, and then the power failed. Now the disk is away, and only the folder it is mounted on is there.
const onNas = { root: OWN, media: join(OTHER, 'CTD Edit Studio media') };
const copy = { from: join(OTHER, '.moving-media'), to: onNas.media };
assert.deepEqual(await startWith({ before, after: onNas, state: 'publishing', prepared: [copy] }), stays);
assert.deepEqual(lookAt(), before);
// The same before anything was copied.
assert.deepEqual(await startWith({ before, after: there, disks: { root: OTHER, media: OTHER } }), stays);
assert.deepEqual([lookAt(), readdirSync(OTHER)], [before, []]);
// Another start is doing this very move. Its half copy is not in the way.
{
  const id = randomUUID();
  const half = join(there.root, `.moving-${id}`, 'half');
  mkdirSync(join(half, '..'), { recursive: true });
  writeFileSync(half, 'x');
  const lock = new DatabaseSync(join(OWN, 'headless/service.lock'));
  lock.exec('BEGIN EXCLUSIVE');
  assert.deepEqual(await startWith({ id, before, after: there }), { status: 1, state: 'queued', error: undefined });
  lock.close();
  assert(existsSync(half), 'the copy of another start was deleted');
  rmSync(there.root, { recursive: true });
}

// Whoever asked has closed the page before the answer. The service must start again all the same.
running = await serve({ SLOW_NOTE: '1' });
const leaving = new AbortController();
const asked = ask(SERVER_STORAGE_PATH, { projects: { folder: 'Disk', path: 'Other' }, media: null }, leaving.signal).catch(() => 'left');
while (!readdirSync(OWN).some((name) => name.startsWith('pending-move.json.'))) await delay(20);
leaving.abort();
assert.equal(await asked, 'left');
assert.deepEqual(await Promise.race([running.ended, delay(30_000, 'still running')]), [RESTART_EXIT_CODE, null]);
const other = new DatabaseSync(join(OWN, DATABASE));
other.exec('BEGIN IMMEDIATE'); // Another program is still writing.
const busy = await occ(SERVE.with(0, 'finish-move'));
other.exec('ROLLBACK');
other.close();
assert.equal(busy.status, 0, busy.err);
running = await serve();
await isWhole('after a move that did not happen');
assert.deepEqual([(await storage()).projects, (await storage()).error, readdirSync(OTHER)], [null, 'busy', []]);
await running.stop();
rmSync(NOTE);

// Before Docker has started it again, what an operator wrote into the configuration counts.
running = await serve();
await running.stop();
const fixed = start(SERVE, { OPENCHATCUT_DATA_DIR: OWN });
await once(fixed.stdout, 'data');
assert.equal((await storage()).fixed, true);
assert.equal((await move({ projects: { folder: 'Disk', path: 'Other' } })).json.reason, 'fixed');
fixed.kill('SIGTERM');
await once(fixed, 'exit');

// Backups are of both: the library where it is now, and the plugins, which stay on the disk of the server.
running = await serve();
await moveTo({ projects: { folder: 'Disk', path: 'Other' } });
running = await serve();
await running.stop();
// What a bucket has is no part of a backup: files that come back may be gone there.
const copies = join(there.root, 'headless/cloud-media.json');
writeFileSync(copies, '{"bucket":"account/bucket","files":{"voice.wav":"8044-1"}}');
const later = join(TEST_ROOT, 'later-backups');
assert.equal((await occ(['backup', 'create', '--to', later])).status, 0);
rmSync(join(OWN, 'plugins'), { recursive: true });
rmSync(join(media(join(OTHER, 'CTD Edit Studio')), 'voice.wav'));
const restored = await occ(['backup', 'restore', '--from', later, '--replace', '--keep-keys']);
assert.equal(restored.status, 0, restored.err);
assert(!existsSync(copies));
assert(existsSync(join(OWN, 'plugins/look.json')) && !existsSync(join(OTHER, 'CTD Edit Studio/plugins')));
running = await serve();
await isWhole('after a restore');
await running.stop();

// ── what people see meanwhile ────────────────────────────────────────────────

const page = await openMovingServer(port, 'the-name-of-the-move');
page.update(5, 10);
const path = `${ORIGIN}${SERVER_STORAGE_PATH}`;
assert.deepEqual(await (await fetch(`${path}?${MOVE_PARAM}=the-name-of-the-move`)).json(), { moving: { phase: 'copying', doneBytes: 5, totalBytes: 10 } });
assert.deepEqual([(await fetch(path)).status, (await fetch(`${path}?${MOVE_PARAM}=other`)).status], [503, 503]);
assert.equal((await (await fetch(`${ORIGIN}${API_PREFIX}/list_projects`, { method: 'POST', body: '{}' })).json()).error.code, 'unavailable');
const shown = await fetch(ORIGIN, { headers: { accept: 'text/html', 'accept-language': 'it' } });
assert.deepEqual([shown.status, shown.headers.get('refresh')], [503, '5']);
assert.match(await shown.text(), /spostando i file/);
page.close();
console.log(`storage.verify: killed at ${steps} moments, the library moves whole or not at all, and never starts empty`);
process.exit(0);
