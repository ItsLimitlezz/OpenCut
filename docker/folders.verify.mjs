// docker/folders.sh against a pretended Docker and a pretended list of mounts: what the server gets of which
// folder, what is refused, and that the installer brings it along.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'occ-folders-')));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const [bin, checkout, media] = ['bin', 'work/checkout', 'media'].map((name) => join(root, name));
for (const folder of [bin, join(checkout, 'docker'), media]) mkdirSync(folder, { recursive: true });
for (const name of ['folders.sh', 'install-headless.sh', 'may-use-docker.sh', 'pull-image.sh']) copyFileSync(join(import.meta.dirname, name), join(checkout, 'docker', name));
for (const name of ['docker-compose.headless.yml', 'docker-compose.web.yml']) copyFileSync(join(import.meta.dirname, '..', name), join(checkout, name));

const FILE = join(checkout, 'docker-compose.folders.yml');
const LOG = join(root, 'calls');
writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$*" >> '${LOG}'
case " $* " in
  *" --images "*) echo the-image ;;
  *" config "*) [ -z "\${BROKEN-}" ] ;;
  *" image inspect "*) [ -n "\${HAS_IMAGE-}" ] ;;
  *" run "*" type=bind,"*"\${BAD_MOUNT-no such}"*) echo 'not a shared or slave mount' >&2; exit 125 ;;
  *" run "*) [ -z "\${BROKEN_RUN-}" ] && echo "\${POINTER-}" ;;
  *" --quiet server "*) echo "\${CONTAINER-}" ;;
  *"{{.Service}}"*) echo "\${SERVICES-server}" ;;
  *"{{json .Config.Env}}"*) echo "\${KEYS-[]}" ;;
  *" ps "*) echo healthy ;;
esac
`);
// MOUNTS has "<target> <folder on its disk> <type> <propagation> <options> <disk>" for each, the last on top.
writeFileSync(join(bin, 'findmnt'), `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in --output) export OUT="$2"; shift ;; --target) export AT="$2"; shift ;; --types) export TYPES="$2"; shift ;; --fstab) printf '%s\\n' "\${FSTAB-}"; exit ;; esac
  shift
done
printf '%s\\n' "$MOUNTS" | awk '
  BEGIN { out = ENVIRON["OUT"]; at = ENVIRON["AT"] "/"; types = ENVIRON["TYPES"]; no = types ~ /^no/; if (no) types = substr(types, 3) }
  { split($0, field, " "); field["TARGET"] = $1; field["FSROOT"] = $2; field["FSTYPE"] = $3; field["PROPAGATION"] = $4; field["OPTIONS"] = $5; field["MAJ:MIN"] = $6 == "" ? $1 : $6 }
  types != "" { if ((index("," types ",", "," $3 ",") > 0) != no) found = found field[out] "\\n"; next }
  $1 == "/" || index(at, $1 "/") == 1 { if (length($1) > longest) found = ""; if (length($1) >= longest) { longest = length($1); found = found field[out] "\\n" } }
  END { printf "%s", found; exit found == "" }'
`);
// Two people have an account, one of them somewhere else if HOME_OF_ANA says so. OWNER owns every folder.
writeFileSync(join(bin, 'getent'), `#!/bin/sh
printf 'root:x:0:0::/root:/bin/sh\\ndaemon:x:1:1::${media}:/bin/false\\nana:x:1001:1001::%s:/bin/sh\\n' "\${HOME_OF_ANA-$HOME}"
`);
writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho "${KERNEL-6.8.0-generic}"\n');
writeFileSync(join(bin, 'stat'), `#!/bin/sh
case "$2" in %u) echo "\${OWNER-1000}" ;; %A) echo "\${HOME_RIGHTS-drwxr-x---}" ;; esac
`);
writeFileSync(join(bin, 'setfacl'), `#!/bin/sh
echo "setfacl $*" >> '${LOG}'
[ -n "\${HAS_ACL-}" ]
`);
writeFileSync(join(bin, 'sync'), '#!/bin/sh\n');
for (const name of ['docker', 'findmnt', 'getent', 'uname', 'stat', 'setfacl', 'sync']) chmodSync(join(bin, name), 0o755);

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
    const { name, writable, unmounted, disks } = known[index];
    assert.deepEqual([type, plain(target), read_only], ['bind', `/folders/${name}`, !writable]);
    assert.equal(bind.create_host_path, true, 'a missing folder would stop the server');
    return { source: plain(source), name, writable, unmounted, disks, later: bind.propagation ?? null };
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
const composed = installed.calls.filter((call) => call.startsWith('compose -f'));
assert(composed.length > 5 && composed.every((call) => call.startsWith(`compose ${all} `)), installed.calls.join('\n'));
// It says how to run it, with the options of this server.
assert.match(works(['add', odd]).stdout, /from the installation on/);
assert.match(works(['add', odd], { CONTAINER: 'c1' }).stdout, /\n\.\/docker\/install-headless\.sh --reuse-image\n$/);
assert.match(works(['add', odd], { CONTAINER: 'c1', SERVICES: 'server\nweb', KEYS: '["OPENCHATCUT_PROVIDER_KEYS_FILE=x"]' }).stdout, /--reuse-image --agent --web\n$/);

// ── Where the server keeps its own files ──
{
  const pointer = (key, name) => ({ CONTAINER: 'c1', POINTER: JSON.stringify({ dataDir: '/home/node/.openchatcut', [key]: `/folders/${name}/a/CTD Edit Studio` }) });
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

// Where disks belong below an approved folder, those of /etc/fstab and those that are there now, but not those of Docker.
assert.deepEqual(add(nas, { MOUNTS: `${DISK}\n${nas}/my "disk" / ext4 shared rw\n${nas}/overlay / overlay shared rw`.replaceAll('my "disk"', 'my"disk"'), FSTAB: `/\n${nas}/away\n${nas}\n${nas}2/other\nnone` }).disks, ['away', 'my"disk"']);

// Docker tries a folder before the server gets it, if there is an image to try it with.
{
  const kept = readFileSync(FILE, 'utf8');
  const tried = works(['add', nas], { HAS_IMAGE: 'yes' }).calls.find((call) => call.startsWith('run '));
  assert.equal(tried, `run --rm --network none --entrypoint true --mount type=bind,"source=${nas}",target=/tried,bind-propagation=rslave the-image`);
  const { status, stderr } = folders(['add', folder('bad')], { HAS_IMAGE: 'yes', BAD_MOUNT: '/bad"' });
  assert.equal(status, 1);
  assert.match(stderr, /not a shared or slave[^]*nothing has changed/);
  assert.doesNotMatch(readFileSync(FILE, 'utf8'), /\/bad'/);
  assert(kept);
}

// ── The usual places ──
{
  const OFFERED = join(checkout, 'docker/.folders-offered');
  let people = 0;
  /** A computer on which nothing is approved yet, with a person, and disks at two places. */
  const computer = () => {
    for (const path of [FILE, OFFERED, join(checkout, '.env')]) rmSync(path, { force: true });
    const HOME = folder(`home-${people += 1}`);
    const places = ['mnt', 'media'].map((name) => folder(`computer-${people}`, name));
    return { HOME, own: join(HOME, 'CTD Projects'), places, env: { HOME, OCC_USUAL_FOLDERS: [...places, join(media, 'not there')].join(':') } };
  };
  const list = () => (existsSync(FILE) ? approved().map(({ source, writable }) => `${writable ? 'rw' : 'ro'} ${source}`) : []);

  // They come first and can be written. What somebody approved before stays as it is.
  let { HOME, own, places: [mnt, disks], env } = computer();
  works(['add', nas]);
  const usual = works(['usual'], env);
  assert.deepEqual(list(), [own, mnt, disks].map((path) => `rw ${path}`).concat(`ro ${nas}`));
  assert.equal(approved()[1].later, 'rslave', 'a disk that comes later appears');
  assert.match(usual.stderr, /administrators can now choose/);
  assert.doesNotMatch(usual.calls.join('\n'), /setfacl/, 'the server is this user');
  // Once: again nothing happens, and what somebody took away or changed stays that way. A place that is new comes.
  works(['remove', mnt]);
  works(['add', disks]);
  rmSync(own, { recursive: true });
  const later = folder('later');
  assert.equal(works(['usual'], env).stderr, '');
  assert.deepEqual(list(), [`rw ${own}`, `ro ${nas}`, `ro ${disks}`]);
  assert(!existsSync(own));
  works(['usual'], { ...env, OCC_USUAL_FOLDERS: `${env.OCC_USUAL_FOLDERS}:${later}` });
  assert.deepEqual(list(), [`rw ${own}`, `ro ${disks}`, `rw ${later}`, `ro ${nas}`]);
  works(['remove', later]);
  // Also when the last one is gone, and the file with it.
  for (const path of [own, nas, disks]) works(['remove', path]);
  assert.equal(works(['usual'], env).stderr, '');
  assert.deepEqual(list(), []);

  // Turned off, for this time and for later.
  for (const [setting, off] of [['', { OCC_USUAL_FOLDERS: 'none' }], ['OCC_WEB_HOST=x\nOCC_USUAL_FOLDERS=none\n', {}]]) {
    ({ HOME, own } = computer());
    writeFileSync(join(checkout, '.env'), setting);
    works(['usual'], { HOME, ...off });
    assert.deepEqual([list(), existsSync(own)], [[], false]);
    assert.deepEqual(readFileSync(OFFERED, 'utf8').trim().split('\n'), [own, '/mnt', '/media']);
  }

  // Never the home folder of somebody, on whatever way it is there: directly, or because its disk is there once more.
  for (const [where, more] of [
    ['directly', ({ places: [place] }) => ({ HOME_OF_ANA: folder(place.slice(media.length), 'people/ana') })],
    ['its disk', ({ HOME: home, places: [place] }) => ({ MOUNTS: `${DISK} d1\n${home} /@home btrfs shared rw d2\n${place}/all / btrfs shared rw d2` })],
    ['Windows', () => ({ KERNEL: '6.6.0-microsoft-standard-WSL2' })],
  ]) {
    const next = computer();
    const { stderr } = works(['usual'], { ...next.env, ...more(next) });
    assert.match(stderr, /home folder in it/, where);
    assert(!list().includes(`rw ${next.places[0]}`) && list().includes(`rw ${next.own}`), where);
  }
  // The same disk, but not that part of it.
  ({ HOME, places: [mnt], env } = computer());
  works(['usual'], { ...env, MOUNTS: `${DISK} d1\n${HOME} /@home btrfs shared rw d2\n${mnt}/films /@films btrfs shared rw d2` });
  assert(list().includes(`rw ${mnt}`));

  // Nor a place in which somebody lets the server only read, or that holds the program, or that Docker refuses.
  ({ own, places: [mnt, disks], env } = computer());
  works(['add', folder(mnt.slice(media.length), 'films')]);
  assert.match(works(['usual'], env).stderr, /approved for reading only: .*films/);
  assert.deepEqual(list(), [own, disks].map((path) => `rw ${path}`).concat(`ro ${mnt}/films`));
  works(['remove', join(mnt, 'films')]);
  works(['usual'], env);
  assert(!list().includes(`rw ${mnt}`), 'taking something away gives nothing');
  ({ own, places: [mnt, disks], env } = computer());
  works(['usual'], { ...env, OCC_USUAL_FOLDERS: `${join(root, 'work')}:${disks}` });
  assert.deepEqual(list(), [own, disks].map((path) => `rw ${path}`));
  ({ own, places: [mnt, disks], env } = computer());
  works(['usual'], { ...env, HAS_IMAGE: 'yes', BAD_MOUNT: `${mnt}"` });
  assert.deepEqual(list(), [own, disks].map((path) => `rw ${path}`));
  works(['usual'], env);
  assert(list().includes(`rw ${mnt}`), 'the next time it can work');

  // Somebody who is not the user of the server gets a folder that both can use, or hears what to do.
  const rights = (path) => (statSync(path).mode & 0o777).toString(8);
  ({ own, env } = computer());
  assert(works(['usual'], { ...env, OWNER: '1001', HAS_ACL: 'yes' }).calls.includes(`setfacl -m u:1000:rwx,d:u:1000:rwx,d:u:1001:rwx ${own}`));
  ({ own, env } = computer());
  works(['usual'], { ...env, OWNER: '1001' });
  assert.match(rights(own), /7$/);
  ({ own, env } = computer());
  assert.match(works(['usual'], { ...env, OWNER: '1001', HOME_RIGHTS: 'drwxr-xr-x' }).stderr, /sudo chown 1000 '.*CTD Projects'/);
  assert.match(rights(own), /[^7]$/, 'not for everybody on this computer');
}

if (spawnSync('shellcheck', ['--version']).status === 0) {
  const scripts = ['folders.sh', 'install-headless.sh'].map((name) => join(import.meta.dirname, name));
  assert.equal(spawnSync('shellcheck', scripts, { encoding: 'utf8' }).stdout, '');
}
console.log('folders.verify: ok');
