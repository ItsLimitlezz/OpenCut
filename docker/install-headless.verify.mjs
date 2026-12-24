// The installer with a stand-in for docker that only writes down how it is called, and what the
// two Compose files say about the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dirname, '..');
const DIR = mkdtempSync(join(tmpdir(), 'occ-install-'));
process.on('exit', () => rmSync(DIR, { recursive: true, force: true }));
const LOG = join(DIR, 'calls');
writeFileSync(join(DIR, 'docker'), `#!/bin/sh
echo "$*" >> '${LOG}'
case " $* " in
  *" config "*) [ -z "\${BROKEN-}" ] || { echo 'OCC_PROVIDER_KEYS_FILE is missing' >&2; exit 1; } ;;
  *" ps "*) echo "\${HEALTH-healthy}" ;;
esac
`);
chmodSync(join(DIR, 'docker'), 0o755);

function install(options, env = {}) {
  writeFileSync(LOG, '');
  const { status, stderr } = spawnSync('sh', [join(ROOT, 'docker/install-headless.sh'), ...options], {
    encoding: 'utf8', env: { PATH: `${DIR}:${process.env.PATH}`, ...env },
  });
  return { status, stderr, calls: readFileSync(LOG, 'utf8').trim().split('\n') };
}
const up = ({ status, stderr, calls }) => {
  assert.equal(status, 0, stderr);
  return calls.find((call) => call.includes(' up '));
};

const base = 'compose -f docker-compose.headless.yml';
const agent = `${base} -f docker-compose.headless.agent.yml`;
const rest = '--detach --wait --wait-timeout 120 server';
assert.equal(up(install([])), `${base} up --build ${rest}`);
assert.equal(up(install(['--reuse-image'])), `${base} up --no-build --pull never ${rest}`);
assert.equal(up(install(['--agent'])), `${agent} up --build ${rest}`);
for (const options of [['--agent', '--reuse-image'], ['--reuse-image', '--agent']]) {
  assert.equal(up(install(options, { HEALTH: 'unhealthy' })), `${agent} up --no-build --pull never --force-recreate ${rest}`);
}
assert(install(['--agent']).calls.every((call) => call.startsWith(agent)));

const unknown = install(['--agent', '--network']);
assert.equal(unknown.status, 2);
assert.match(unknown.stderr, /--reuse-image.*--agent/);
assert.deepEqual(unknown.calls, ['']);
const broken = install(['--agent'], { BROKEN: '1' });
assert.equal(broken.status, 1);
assert.equal(broken.stderr.split('\n').filter(Boolean).length, 1);

// Only the added file opens the network, and neither lets anyone in.
const read = (name) => yaml.load(readFileSync(join(ROOT, name), 'utf8')).services.server;
const closed = read('docker-compose.headless.yml');
const open = read('docker-compose.headless.agent.yml');
assert.equal(closed.network_mode, 'none');
assert.equal(open.network_mode, 'bridge');
assert.deepEqual([closed.ports, open.ports], [undefined, undefined]);
const [keys] = open.volumes;
assert.equal(keys.target, open.environment.OPENCHATCUT_PROVIDER_KEYS_FILE);
assert.equal(keys.read_only, true);

console.log('install-headless.verify: options, a missing setting and the network passed');
