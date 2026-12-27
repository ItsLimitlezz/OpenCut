// The one-command installer, read from a pipe as people run it, with stand-ins for docker, git, sudo and the rest.
// What the stand-ins cannot show, .github/workflows/install-server.yml does on a new computer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = readFileSync(join(import.meta.dirname, 'get-server.sh'), 'utf8');
const ROOT = mkdtempSync(join(tmpdir(), 'occ-get-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));
const LOG = join(ROOT, 'calls');
const BIN = join(ROOT, 'bin');
mkdirSync(BIN);
const program = (name, body) => writeFileSync(join(BIN, name), `#!/bin/sh\necho "${name} $*" >> '${LOG}'\n${body}\n`, { mode: 0o755 });
const step = (name) => `printf '#!/bin/sh\\necho "${name} $*" >> "${LOG}"\\n[ "\${FAILS-0}" -lt "\$(grep -c "^${name}" "${LOG}")" ]\\n' > "$dir/docker/${name}"; chmod +x "$dir/docker/${name}"`;
// HEAD is c3. PUBLISHED names the versions that GitHub has finished.
program('git', `[ "$1" != -C ] || shift 2
case "$1" in
  clone)
    [ -z "\${OFFLINE-}" ] || exit 128
    for dir; do :; done
    mkdir -p "$dir/.git" "$dir/docker"
    ${step('install-headless.sh')}
    ${step('upgrade-headless.sh')}
    ${step('update-helper.sh')}
    printf '#!/bin/sh\\necho "pull-image.sh $*" >> "${LOG}"\\n' > "$dir/docker/pull-image.sh"; chmod +x "$dir/docker/pull-image.sh"
    printf '#!/bin/sh\\necho "image:$1"\\n' > "$dir/docker/server-image.sh"; chmod +x "$dir/docker/server-image.sh"
    cp '${join(import.meta.dirname, 'get-server.sh')}' "$dir/docker/" ;;
  fetch) [ -z "\${OFFLINE-}" ] ;;
  merge) [ -z "\${CHANGED-}" ] ;;
  rev-list) printf 'c3\\nc2\\nc1\\n' ;;
esac`);
const HAS = (name) => `[ -f '${ROOT}/${name}' ]`;
program('docker', `case " $* " in
  " compose version ") [ -z "\${NO_COMPOSE-}" ] || ${HAS('compose')} ;;
  " manifest inspect "*) case " \${PUBLISHED-c3 c2 c1} " in *" \${3#image:} "*) ;; *) exit 1 ;; esac ;;
  " info ")
    if [ -n "\${STOPPED-}" ] && ! ${HAS('started')}; then echo 'Cannot connect to the Docker daemon' >&2; exit 1; fi
    [ -n "\${MAY_USE_DOCKER-yes}\${IS_NEW_IN_GROUP-}\${BY_SUDO-}" ] || { echo 'permission denied while trying to connect' >&2; exit 1; } ;;
  *" ps --all --filter "*) echo "\${OTHER-}" ;;
  *" ps --all --quiet server "*) echo "\${CONTAINER-}" ;;
  " inspect --format {{.State.StartedAt}} "*) echo "\${STARTED-2026-01-01T00:00:00Z}" ;;
  *" --status running web "*) echo "\${CONTAINER-}" ;;
  *" --status running server "*) ;;
  *" config --images server ") echo the-image ;;
  *" user list --json "*) [ -z "\${SILENT-}" ] || exit 1; printf '%s\\n' "\${PEOPLE-[]}" ;;
  *" user list "*) [ -z "\${SILENT-}" ] || exit 1; echo "\${PEOPLE-Nobody yet.}" ;;
  *" user add "* | *" user reset "*) echo https://the.link ;;
esac`);
program('id', 'case "$1" in -u) echo "${USER_ID-1005}" ;; -nG) echo "users ${GROUPS_NOW-}" ;; *) echo "${USER_NAME-Ana Ü.}" ;; esac');
program('uname', 'case "$1" in -m) echo "${PROCESSOR-x86_64}" ;; *) echo Linux ;; esac');
program('ip', `case "$*" in
  '-6 route'*) [ -z "\${IPV6_ONLY-}" ] || echo "2606:4700:4700::1111 via fe80::1 dev eth0" ;;
  *route*) [ -n "\${IPV6_ONLY-}" ] || [ -n "\${NO_NETWORK-}" ] || echo "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.20 uid 1000" ;;
  *) echo "2: eth0 inet 192.168.1.20/24 brd 192.168.1.255" ;;
esac`);
program('ss', 'for port in ${BUSY-}; do case "$2" in "sport = :$port") echo LISTEN ;; esac; done');
program('df', 'printf "head\\n/dev/sda1 1 1 %s 1%% /\\n" "$((${FREE_GB-50} * 1048576))"');
program('loginctl', 'case "$*" in *enable-linger*) [ -z "${NO_POLKIT-}" ] ;; *) echo no ;; esac');
program('sudo', `[ -z "\${NO_SUDO-}" ] || exit 1
case "$*" in
  *' update '*) [ "\$(grep -c 'apt-get update' '${LOG}')" -gt "\${LOCKED-0}" ] || { echo 'E: Could not get lock /var/lib/apt/lists/lock'; exit 100; }
    [ -z "\${NO_LISTS-}" ] || echo 'Err:5 http://archive.ubuntu.com/ubuntu resolute Release' ;;
  *' install '*) [ -z "\${BROKEN-}" ] || ${HAS('configured')} || exit 100; touch '${ROOT}/compose' ;;
  *'dpkg --configure -a') touch '${ROOT}/configured' ;;
  *'enable --now docker') [ -n "\${NEVER_STARTS-}" ] || touch '${ROOT}/started' ;;
  'docker info') BY_SUDO=yes docker info ;;
esac`);
program('dpkg', 'case "$2" in docker-ce) [ -n "${FROM_DOCKER-}" ] ;; esac');
program('getent', '[ -z "${NO_GROUP-}" ]');
program('sync', '');
program('add-apt-repository', '');
program('apt-get', '');
program('apt-cache', `for name; do :; done
case " \${PACKAGES-docker.io=29 docker-compose-v2=2.40.3 docker-cli=} " in *" $name="*) echo "Version: $(printf '%s\\n' \${PACKAGES-docker-compose-v2=2.40.3} | sed -n "s/^$name=//p")" ;; esac`);
program('sg', 'sh -c "$3"');

const LINUX = { ubuntu: 'ID=ubuntu\nID_LIKE=debian', debian: 'ID=debian', fedora: 'ID=fedora', rocky: 'ID="rocky"\nID_LIKE="rhel centos fedora"', arch: 'ID=arch', suse: 'ID="opensuse-leap"\nID_LIKE="suse opensuse"', other: 'ID=void' };
for (const [name, text] of Object.entries(LINUX)) writeFileSync(join(ROOT, name), `NAME="Some Linux"\n${text}\n`);

let count = 0;
function run({ linux = 'ubuntu', without = [], ...env } = {}, home = join(ROOT, `home-${count += 1}`)) {
  mkdirSync(home, { recursive: true });
  writeFileSync(LOG, '');
  for (const name of ['compose', 'started', 'configured']) rmSync(join(ROOT, name), { force: true });
  let bin = BIN;
  if (without.length) {
    // Of this computer only what the script needs, because it may have what the pretended one lacks.
    bin = join(ROOT, `bin-${count}`);
    const tools = ['sh', 'sed', 'grep', 'head', 'tail', 'tr', 'cut', 'awk', 'mv', 'rm', 'rmdir', 'mkdir', 'cat', 'cp', 'chmod', 'touch', 'curl', ...['git', 'docker', 'id', 'uname', 'ip', 'ss', 'df', 'loginctl', 'sudo', 'dpkg', 'getent', 'sync', 'apt-get', 'apt-cache', 'add-apt-repository', 'sg']];
    const lines = tools.filter((name) => !without.includes(name)).map((name) => `ln -s "$([ -x '${BIN}/${name}' ] && echo '${BIN}/${name}' || command -v ${name})" '${bin}/${name}'`);
    mkdirSync(bin);
    spawnSync('sh', ['-c', lines.join('\n')]);
  }
  const { status, stdout, stderr } = spawnSync('/bin/sh', [], {
    input: SCRIPT, encoding: 'utf8', env: { PATH: without.length ? bin : `${bin}:${process.env.PATH}`, HOME: home, OCC_OS_RELEASE: join(ROOT, linux), ...env },
  });
  const dir = join(home, 'ctd-edit-studio');
  return { status, stdout, stderr, home, dir, calls: readFileSync(LOG, 'utf8'), settings: existsSync(join(dir, '.env')) ? readFileSync(join(dir, '.env'), 'utf8') : undefined };
}
const works = (result) => { assert.equal(result.status, 0, result.stderr); return result; };
/** It stops before anything runs, and says what is wrong and what to do. */
const refuses = (env, ...texts) => {
  const result = run(env);
  assert.equal(result.status, 1);
  for (const text of [/^Stopped: /m, ...texts]) assert.match(result.stderr, text);
  assert.doesNotMatch(result.calls, /(install|upgrade)-headless/);
  return result;
};

const first = works(run());
assert.equal(first.settings, 'OCC_WEB_HOST=192.168.1.20\nOCC_WEB_TLS=internal\n');
assert.match(first.calls, /\ninstall-headless\.sh --web --download\nupdate-helper\.sh install\n/);
assert.match(first.calls, /user add ana\. --admin/);
assert.match(first.stdout, /https:\/\/the\.link/);
assert.doesNotMatch(first.calls, /sudo|user reset/);

// Once more: what somebody has set stays, nobody gets a second account, and a used server gets a backup first.
const ACTIVE = '[\n  {\n    "login": "ana",\n    "state": "active"\n  }\n]';
writeFileSync(join(first.dir, '.env'), 'OCC_WEB_HOST=edit.example\n');
const again = works(run({ PEOPLE: ACTIVE, OTHER: first.dir, CONTAINER: 'c' }, first.home));
assert.equal(again.settings, 'OCC_WEB_HOST=edit.example\n');
assert.match(again.calls, /\nupgrade-headless\.sh --web --download\n/);
assert.doesNotMatch(again.calls, /clone|user (add|reset)|\ninstall-headless/);
// After an interruption before anybody had an account there is nothing to back up. A lost link comes again.
assert.match(works(run({ CONTAINER: 'c' }, first.home)).calls, /\ninstall-headless\.sh --web/);
assert.match(works(run({ CONTAINER: 'c', PEOPLE: ACTIVE.replace('active', 'invitation expired') }, first.home)).calls, /user reset ana\n/);

// The newest version that GitHub has finished, and on an existing server never one that somebody's changes are in the way of.
assert.match(works(run({ PUBLISHED: 'c1 c2' })).calls, /git reset --quiet --hard c2\n/);
assert.match(works(run({ PUBLISHED: 'c1 c2' }, first.home)).calls, /git merge --quiet --ff-only c2\n/);
const changed = run({ CHANGED: 'yes' }, first.home);
assert.equal(changed.status, 1);
assert.match(changed.stderr, /git -C '.*' stash/);

// Ports: the next free ones, and what to do if one is taken later.
assert.match(works(run({ BUSY: '80 8443' })).settings, /OCC_WEB_PORT=8444\nOCC_WEB_HTTP_PORT=8080\n$/);
const taken = run({ BUSY: '443' }, first.home);
assert.equal(taken.status, 1);
assert.match(taken.stderr, /uses port 443[\s\S]*ss -ltnp[\s\S]*OCC_WEB_PORT=8443/);
// A router gave it another number.
writeFileSync(join(first.dir, '.env'), 'OCC_WEB_HOST=192.168.1.77\n');
assert.match(works(run({}, first.home)).stdout, /at 192\.168\.1\.77, but its number is 192\.168\.1\.20 now[\s\S]*sed -i/);

// Docker: a user without the right to use it, one whose login is older than the right, and Docker that does not run.
const newInGroup = works(run({ MAY_USE_DOCKER: '' }));
assert.match(newInGroup.calls, /sudo usermod -aG docker Ana Ü\.\nsg docker/);
assert.equal(newInGroup.calls.match(/clone/g).length, 1);
assert.doesNotMatch(newInGroup.calls, /restart/);
assert.match(works(run({ MAY_USE_DOCKER: '', NO_GROUP: 'yes' })).calls, /groupadd --system docker\nsudo snap disable docker\nsudo snap enable docker\n[\s\S]*sudo usermod/);
assert.doesNotMatch(works(run({ MAY_USE_DOCKER: '', GROUPS_NOW: 'docker' })).calls, /usermod/);
refuses({ MAY_USE_DOCKER: '', GROUPS_NOW: 'docker', without: ['sg'] }, /Restart this computer/);
assert.match(works(run({ STOPPED: 'yes' })).calls, /sudo systemctl restart docker\.socket\nsudo systemctl enable --now docker\n/);
refuses({ STOPPED: 'yes', NEVER_STARTS: 'yes' }, /Docker does not start/, /journalctl/);
assert.match(works(run({ NO_POLKIT: 'yes' })).calls, /sudo loginctl enable-linger Ana/);

// Programs: their names in each Linux, an installation that was interrupted, and what to type where it cannot do it.
const installs = (env, names) => assert(works(run({ NO_COMPOSE: 'yes', ...env })).calls.includes(` install -yq ${names}\n`), names);
installs({}, 'git curl docker.io docker-compose-v2 docker-cli');
installs({ PACKAGES: 'docker.io=26 docker-compose=2.26.1-4 docker-cli=26' }, 'git curl docker.io docker-compose docker-cli');
installs({ FROM_DOCKER: 'yes' }, 'git curl docker-compose-plugin');
installs({ BROKEN: 'yes' }, 'git curl docker.io docker-compose-v2 docker-cli');
const busy = works(run({ NO_COMPOSE: 'yes', LOCKED: '3', OCC_RETRY_SECONDS: '0' }));
assert.equal(busy.calls.match(/sudo .*apt-get update/g).length, 4);
assert.equal(busy.stdout.match(/updates itself/g).length, 1);
refuses({ NO_COMPOSE: 'yes', PACKAGES: '', NO_LISTS: 'yes' }, /Check the internet connection/);
refuses({ NO_COMPOSE: 'yes', PACKAGES: '' }, /\n {2}sudo add-apt-repository -y universe\n/);
refuses({ NO_COMPOSE: 'yes', PACKAGES: '', linux: 'debian', without: ['add-apt-repository'] }, /get\.docker\.com/);
refuses({ NO_COMPOSE: 'yes', linux: 'debian', PACKAGES: 'docker.io=26 docker-compose=1.29.2-3' }, /\n {2}curl -fsSL https:\/\/get\.docker\.com \| sudo sh\n/);
for (const [linux, line] of Object.entries({
  fedora: /get\.docker\.com \| sudo sh\n {2}sudo systemctl enable --now docker\n/, rocky: /docker-compose-plugin\n {2}sudo systemctl/, arch: /pacman/, suse: /zypper/, other: /docs\.docker\.com/,
})) refuses({ NO_COMPOSE: 'yes', linux, without: ['apt-get'] }, line, /Then run the same command again/);

refuses({ OTHER: '/srv/other' }, /already has a server, in \/srv\/other/, /upgrade-headless\.sh --web --download/);
refuses({ FREE_GB: '3' }, /only 3 GB free/);
assert.doesNotMatch(refuses({ FREE_GB: '3', NO_COMPOSE: 'yes' }).calls, /sudo/);
refuses({ OFFLINE: 'yes' }, /GitHub.*does not answer/);
refuses({ OFFLINE: 'yes', IPV6_ONLY: 'yes' }, /only the new kind of internet address/);
refuses({ NO_NETWORK: 'yes' }, /no number in a network/);
refuses({ USER_ID: '0' }, /adduser anna/);
refuses({ PROCESSOR: 'aarch64' }, /Raspberry Pi/);
refuses({ NO_COMPOSE: 'yes', NO_SUDO: 'yes' }, /usermod -aG sudo Ana/);
refuses({ NO_COMPOSE: 'yes', without: ['sudo'] }, /has no "sudo"/, /su - -c 'apt-get update && apt-get install -y sudo && usermod/);

// A server that does not start. If its container has never run, the image may be broken and comes once more, but
// only once. As soon as somebody may have worked with it, only the way with a backup is left.
const failed = run({ FAILS: '99' });
assert.equal(failed.status, 1);
assert.match(failed.stderr, /does not run yet[\s\S]*same command again/);
assert.doesNotMatch(failed.calls, /\npull-image/);
const BROKEN = { CONTAINER: 'c', SILENT: 'yes', STARTED: '0001-01-01T00:00:00Z' };
const ONCE_MORE = /\ninstall-headless\.sh [^\n]*\n(?:docker[^\n]*\n)*pull-image\.sh --forget the-image\ninstall-headless\.sh /;
assert.match(run({ ...BROKEN, FAILS: '1' }).calls, ONCE_MORE);
const never = run({ ...BROKEN, FAILS: '99' });
assert.equal(never.status, 1);
assert.equal(never.calls.match(/^install-headless/gm).length, 2);
const used = run({ ...BROKEN, FAILS: '99', STARTED: '2026-01-01T00:00:00Z' });
assert.match(used.calls, /\nupgrade-headless/);
assert.doesNotMatch(used.calls, /\npull-image/);
mkdirSync(join(never.home, '.config/systemd/user'), { recursive: true });
writeFileSync(join(never.home, '.config/systemd/user/openchatcut-update.service'), '');
assert.match(run({ ...BROKEN, FAILS: '99' }, never.home).calls, /\nupgrade-headless/);

if (spawnSync('shellcheck', ['--version']).status === 0) {
  assert.equal(spawnSync('shellcheck', [join(import.meta.dirname, 'get-server.sh')], { encoding: 'utf8' }).stdout, '');
}
console.log('get-server.verify: ok');
