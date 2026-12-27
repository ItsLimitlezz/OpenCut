// docker/folders.sh against a pretended Docker and a pretended list of mounts: what the server gets of which
// folder, what is refused, and that the installer brings it along.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'occ-folders-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const [bin, checkout, media] = ['bin', 'work/checkout', 'media'].map((name) => join(root, name));
for (const folder of [bin, join(checkout, 'docker'), media]) mkdirSync(folder, { recursive: true });
for (const name of ['folders.sh', 'install-headless.sh']) copyFileSync(join(import.meta.dirname, name), join(checkout, 'docker', name));
for (const name of ['docker-compose.headless.yml', 'docker-compose.web.yml']) copyFileSync(join(import.meta.dirname, '..', name), join(checkout, name));

const FILE = join(checkout, 'docker-compose.folders.yml');
const LOG = join(root, 'calls');
writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${LOG}'
case " $* " in
  *" config "*) [ -z "\${BROKEN-}" ] ;;
  *" run "*) [ -z "\${BROKEN_RUN-}" ] && echo "\${POINTER-}" ;;
  *" --quiet server "*) echo "\${CONTAINER-}" ;;
  *"{{.Service}}"*) echo "\${SERVICES-server}" ;;
  *"{{json .Config.Env}}"*) echo "\${KEYS-[]}" ;;
  *" ps "*) echo healthy ;;
esac
`);
// MOUNTS has "<target> <folder on its disk> <type> <propagation> <options>" for each, the last on top.
writeFileSync(join(bin, 'findmnt'), `#!${process.execPath}
const args = process.argv.slice(2);
const of = (name) => args[args.indexOf(name) + 1];
const mounts = process.env.MOUNTS.split('\\n').map((line) => line.split(' ')).map(([TARGET, FSROOT, FSTYPE, PROPAGATION, OPTIONS]) => ({ TARGET, FSROOT, FSTYPE, PROPAGATION, OPTIONS }));
const isIn = ({ TARGET }, path) => TARGET === '/' || (path + '/').startsWith(TARGET + '/');
const longest = args.includes('--target') && Math.max(...mounts.filter((mount) => isIn(mount, of('--target'))).map(({ TARGET }) => TARGET.length));
const found = args.includes('--types') ? mounts.filter(({ FSTYPE }) => FSTYPE === of('--types'))
  : mounts.filter((mount) => isIn(mount, of('--target')) && mount.TARGET.length === longest);
for (const mount of found) console.log(mount[of('--output')]);
process.exitCode = found.length ? 0 : 1;
`);
for (const name of ['docker', 'findmnt']) chmodSync(join(bin, name), 0o755);

const DISK = '/ / ext4 shared rw';
function run(script, args, { cwd = root, ...env } = {}) {
  writeFileSync(LOG, '');
  const { status, stdout, stderr } = spawnSync(join(checkout, 'docker', script), args, {
    encoding: 'utf8', cwd, env: { PATH: `${bin}:${process.env.PATH}`, MOUNTS: DISK, ...env },
  });
  return { status, stdout, stderr, calls: readFileSync(LOG, 'utf8').trim().split('\n') };
}
const folders = (args, env) => run('folders.sh', args, env);
const works = (args, env) => {
  const result = folders(args, env);
  assert.equal(result.status, 0, result.stderr);
  return result;
};
/** What Compose makes of the file. */
function approved() {
  const { server } = yaml.load(readFileSync(FILE, 'utf8')).services;
  const plain = (text) => {
    assert.doesNotMatch(text.replaceAll('$$', ''), /\$/, 'Compose would put a setting here');
    return text.replaceAll('$$', '$');
  };
  assert.equal(server.environment.OPENCHATCUT_FOLDERS_DIR, '/folders');
  const known = JSON.parse(plain(server.environment.OPENCHATCUT_FOLDERS));
  assert.equal(known.length, server.volumes.length);
  return server.volumes.map(({ type, source, target, read_only, bind }, index) => {
    const { name, writable, unmounted } = known[index];
    assert.deepEqual([type, plain(target), read_only], ['bind', `/folders/${name}`, !writable]);
    assert.equal(bind.create_host_path, true, 'a missing folder would stop the server');
    return { source: plain(source), name, writable, unmounted, later: bind.propagation ?? null };
  });
}
const folder = (...parts) => {
  const path = join(media, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};

// ── Names ──
const odd = folder(`it's "a": \${HOME} \\ #1`);
const cyrillic = folder('Видео 2026');
const paths = [folder('Videos'), odd, cyrillic, folder('b', 'Videos'), folder('...'), folder('c', 'Videos')];
for (const path of paths) works(['add', path]);
assert.deepEqual(approved().map(({ source }) => source), paths);
const names = approved().map(({ name }) => name);
assert.deepEqual([names[0], ...names.slice(2)], ['Videos', 'Видео 2026', 'Videos-2', 'folder', 'Videos-3']);
assert.match(names[1], /^it-s [\w .-]+$/);
assert(approved().every(({ writable, unmounted, later }) => !writable && unmounted === '' && later === 'rslave'));

// Again, in another way of writing it, with other rights: still the same one.
symlinkSync(join(media, 'Videos'), join(root, 'link'));
works(['add', 'link/', '--writable']);
assert.deepEqual(approved().filter(({ source }) => source === paths[0]).map(({ name, writable }) => [name, writable]), [['Videos', true]]);
assert.equal(approved().length, paths.length);
assert.match(works(['list']).stdout, new RegExp(`^read and write  Videos  ${paths[0]}$`, 'm'));

// ── What is refused changes nothing ──
const before = readFileSync(FILE, 'utf8');
writeFileSync(join(media, 'file.mp4'), '');
for (const [path, reason] of [
  ['/', /too much/], [checkout, /program itself/], [join(checkout, 'docker'), /program itself/], [join(root, 'work'), /program itself is in this folder/],
  [join(media, 'file.mp4'), /not a folder/], [join(media, 'missing'), /not a folder/], [folder('two\nlines'), /invisible/], [folder('tab\there'), /invisible/], [folder('line\u2028'), /invisible/],
]) {
  const { status, stderr } = folders(['add', path]);
  assert.equal(status, 1, path);
  assert.match(stderr, reason);
}
assert.equal(folders(['add', folder('new')], { BROKEN: '1' }).status, 1);
for (const args of [[], ['add'], ['add', media, media], ['add', media, '--write'], ['remove'], ['remove', media, '--writable'], ['list', media]]) assert.equal(folders(args).status, 2, args.join(' '));
assert.equal(folders(['remove', media]).status, 1);
assert.equal(readFileSync(FILE, 'utf8'), before);
assert(!existsSync(`${FILE}.new`));

// ── The installer ──
const all = '-f docker-compose.headless.yml -f docker-compose.web.yml -f docker-compose.folders.yml';
const installed = run('install-headless.sh', ['--web', '--reuse-image'], { SERVICES: 'web' });
assert.equal(installed.status, 0, installed.stderr);
assert(installed.calls.length > 5 && installed.calls.every((call) => call.startsWith(`compose ${all} `)), installed.calls.join('\n'));
// It says how to run it, with the options of this server.
assert.match(works(['add', odd]).stdout, /from the installation on/);
assert.match(works(['add', odd], { CONTAINER: 'c1' }).stdout, /\n\.\/docker\/install-headless\.sh --reuse-image\n$/);
assert.match(works(['add', odd], { CONTAINER: 'c1', SERVICES: 'server\nweb', KEYS: '["OPENCHATCUT_PROVIDER_KEYS_FILE=x"]' }).stdout, /--reuse-image --agent --web\n$/);

// ── Where the server keeps its own files ──
{
  const pointer = (key, name) => ({ CONTAINER: 'c1', POINTER: JSON.stringify({ dataDir: '/home/node/.openchatcut', [key]: `/folders/${name}/a/OpenChatCut` }) });
  const kept = readFileSync(FILE, 'utf8');
  for (const env of [pointer('dataDir', 'Videos'), pointer('mediaDir', 'Videos')]) {
    for (const args of [['remove', paths[0]], ['add', paths[0]]]) assert.match(folders(args, env).stderr, /keeps its own projects or media/);
  }
  assert.match(folders(['remove', paths[0]], { CONTAINER: 'c1', BROKEN_RUN: '1' }).stderr, /cannot say/);
  assert.equal(readFileSync(FILE, 'utf8'), kept);
  works(['add', paths[0], '--writable'], pointer('dataDir', 'Videos'));
  works(['add', paths[0]], pointer('dataDir', 'Videos-2')); // Another one.
}

// ── Taking it back, also when the folder is gone ──
rmSync(odd, { recursive: true });
for (const path of [...paths.slice(1), 'link']) works(['remove', path]);
assert(!existsSync(FILE));
assert.match(works(['list']).stdout, /No folder/);
assert(!run('install-headless.sh', []).calls.some((call) => call.includes('folders')));

// ── A NAS ──
const nas = folder('nas');
const share = folder('nas', 'Films');
const mounted = (type, { propagation = 'shared', options = 'rw', on = nas, folderOnDisk = '/' } = {}) => ({ MOUNTS: `${DISK}\n${on} ${folderOnDisk} ${type} ${propagation} ${options}` });
const add = (path, env, ...options) => {
  const result = works(['add', path, ...options], env);
  return { ...result, ...approved().find(({ source }) => source === path) };
};
// The server hears how the folder looks while the NAS is away.
assert.deepEqual([add(nas, mounted('nfs4')).unmounted, add(nas, mounted('nfs4')).stderr], [nas, '']);
const inside = add(share, mounted('nfs4', { folderOnDisk: '/export' }));
assert.equal(inside.unmounted, share);
assert.match(inside.stderr, /appears after a restart/);
// The folder below it is on a disk of its own, too.
assert.equal(add(share, { MOUNTS: `${DISK}\n${media} /@media btrfs shared rw\n${nas} / cifs shared rw` }).unmounted, '/@media/nas/Films');
// Its own disk shows it under the same name, so a look at that tells nothing.
assert.equal(add(nas, mounted('ext4', { folderOnDisk: nas })).unmounted, '');
// Docker refuses to start a container that wants news of a mount which gives none.
const alone = add(nas, mounted('nfs4', { propagation: 'private' }));
assert.equal(alone.later, null);
assert.match(alone.stderr, /after a restart/);
assert.equal(add(nas, mounted('nfs4', { propagation: 'private,slave' })).later, 'rslave');

const kept = readFileSync(FILE, 'utf8');
const automatic = { MOUNTS: `${DISK}\n${nas} / autofs shared rw\n${nas} / nfs4 shared rw` };
for (const path of [nas, share]) {
  const { status, stderr } = folders(['add', path], automatic);
  assert.equal(status, 1);
  assert.match(stderr, /nofail[^]*--on-demand/);
}
const mine = folders(['add', share], mounted('fuse.gvfsd-fuse', { options: 'rw,user_id=1000' }));
assert.deepEqual([mine.status, /Only the person/.test(mine.stderr)], [1, true]);
assert.equal(readFileSync(FILE, 'utf8'), kept);
assert.equal(add(nas, automatic, '--on-demand').unmounted, nas);
assert.equal(add(nas, mounted('fuse.rclone', { options: 'rw,allow_other' })).later, 'rslave');

if (spawnSync('shellcheck', ['--version']).status === 0) {
  const scripts = ['folders.sh', 'install-headless.sh'].map((name) => join(import.meta.dirname, name));
  assert.equal(spawnSync('shellcheck', scripts, { encoding: 'utf8' }).stdout, '');
}
console.log('folders.verify: ok');
