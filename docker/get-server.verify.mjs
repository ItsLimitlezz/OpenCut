// The one-command installer, read from a pipe as people run it, with stand-ins for docker, git, sudo and the rest.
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
const STEP = (name) => `printf '#!/bin/sh\\necho "${name} $*" >> "${LOG}"\\n' > "$dir/docker/${name}"; chmod +x "$dir/docker/${name}"`;
program('git', `[ "$1" = clone ] || exit 0
for dir; do :; done
mkdir -p "$dir/.git" "$dir/docker"
${STEP('install-headless.sh')}
${STEP('update-helper.sh')}`);
program('docker', `case " $* " in
  " compose version ") [ -z "\${NO_COMPOSE-}" ] || [ -f '${ROOT}/compose' ] ;;
  " info ") [ -n "\${MAY_USE_DOCKER-yes}" ] || [ -n "\${IS_NEW_IN_GROUP-}" ] ;;
  *" ps --all "*) echo "\${SERVER_IN-}" ;;
  *" user list "*) echo "\${PEOPLE-Nobody yet.}" ;;
  *" user add "*) echo https://the.link ;;
esac`);
program('id', 'case "$1" in -u) echo 1000 ;; *) echo Ana ;; esac');
program('uname', 'echo Linux');
program('ip', 'echo "1.1.1.1 via 192.168.1.1 dev eth0 src 192.168.1.20 uid 1000"');
program('ss', '[ -z "${BUSY-}" ] || echo LISTEN');
program('df', 'printf "head\\n/dev/sda1 1 1 %s 1%% /\\n" "$((${FREE_GB-50} * 1048576))"');
program('sudo', `case "$*" in *docker-compose-v2*) touch '${ROOT}/compose' ;; esac`);
program('dpkg', '');
writeFileSync(join(ROOT, 'ubuntu'), 'NAME="Ubuntu"\nID=ubuntu\n');
writeFileSync(join(ROOT, 'fedora'), 'ID=fedora\n');
program('sg', 'sh -c "$3"');
program('curl', `cat '${join(import.meta.dirname, 'get-server.sh')}'`);

let count = 0;
function run(env = {}, home = join(ROOT, `home-${count += 1}`)) {
  mkdirSync(home, { recursive: true });
  writeFileSync(LOG, '');
  const { status, stdout, stderr } = spawnSync('sh', [], { input: SCRIPT, encoding: 'utf8', env: { PATH: `${BIN}:${process.env.PATH}`, HOME: home, ...env } });
  const dir = join(home, 'ctd-edit-studio');
  return { status, stdout, stderr, home, dir, calls: readFileSync(LOG, 'utf8'), settings: existsSync(join(dir, '.env')) ? readFileSync(join(dir, '.env'), 'utf8') : undefined };
}
const works = (result) => { assert.equal(result.status, 0, result.stderr); return result; };
const refuses = (env, reason) => {
  const result = run(env);
  assert.equal(result.status, 1);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.calls, /install-headless/);
};

const first = works(run());
assert.equal(first.settings, 'OCC_WEB_HOST=192.168.1.20\nOCC_WEB_TLS=internal\n');
assert.match(first.calls, /install-headless\.sh --web --download\nupdate-helper\.sh install/);
assert.match(first.calls, /user add ana --admin/);
assert.match(first.stdout, /https:\/\/the\.link/);
assert.doesNotMatch(first.calls, /sudo/);

// Once more in the same folder: what somebody has set stays, and nobody gets a second account.
writeFileSync(join(first.dir, '.env'), 'OCC_WEB_HOST=edit.example\n');
const again = works(run({ PEOPLE: 'LOGIN  NAME', SERVER_IN: first.dir }, first.home));
assert.equal(again.settings, 'OCC_WEB_HOST=edit.example\n');
assert.doesNotMatch(again.calls, /clone|user add/);

assert.match(works(run({ BUSY: 'yes' })).settings, /OCC_WEB_PORT=8443\nOCC_WEB_HTTP_PORT=8080\n$/);

const newInGroup = works(run({ MAY_USE_DOCKER: '' }));
assert.match(newInGroup.calls, /sudo usermod -aG docker Ana\n/);
assert.match(newInGroup.stdout, /Restart this computer once/);

refuses({ NO_COMPOSE: 'yes', OCC_OS_RELEASE: join(ROOT, 'fedora') }, /Docker with Compose/);
assert.match(works(run({ NO_COMPOSE: 'yes', OCC_OS_RELEASE: join(ROOT, 'ubuntu') })).calls, /sudo apt-get install -yq git curl docker\.io docker-compose-v2\n/);
refuses({ SERVER_IN: '/srv/other' }, /already has a server, in \/srv\/other/);
refuses({ FREE_GB: '3' }, /only 3 GB free/);

console.log('get-server.verify: ok');
