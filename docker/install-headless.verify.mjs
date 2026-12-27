// The installer with a stand-in for docker that only writes down how it is called, and what the
// two Compose files say about the network.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  *" --images "*) echo openchatcut-web:0.2.18 ;;
  " compose version ") exit "\${COMPOSE-0}" ;;
  " info ") [ -z "\${DENIED-}" ] || { echo 'permission denied while trying to connect to the docker API' >&2; exit 1; } ;;
  " pull "*) [ "\${PULL-0}" = 0 ] || { echo 'not found' >&2; exit 1; } ;;
  " image inspect "*) [ -z "\${NEW-}" ] ;;
  *" config "*) [ -z "\${BROKEN-}" ] || { echo 'OCC_PROVIDER_KEYS_FILE is missing' >&2; exit 1; } ;;
  *"{{.Service}}"*) echo "\${SERVICES-server}" ;;
  *" exec -T web cat "*) [ -z "\${CADDYFILE-}" ] || cat "\$CADDYFILE" ;;
  *" occ doctor "*) echo "\${DOCTOR-}"; exit "\${ILL-0}" ;;
  *" user list "*) echo "\${PEOPLE-Nobody yet.}" ;;
  *" ps "*) echo "\${HEALTH-healthy}" ;;
esac
`);
chmodSync(join(DIR, 'docker'), 0o755);
// A checkout whose commit and origin are known.
writeFileSync(join(DIR, 'git'), `#!/bin/sh
case "$1" in config) echo https://github.com/Some/App.git ;; *) echo 1234 ;; esac
`);
chmodSync(join(DIR, 'git'), 0o755);

// In a checkout of its own, because the installer also approves folders of the machine.
const CHECKOUT = join(DIR, 'checkout');
mkdirSync(join(CHECKOUT, 'docker'), { recursive: true });
for (const name of ['install-headless.sh', 'server-image.sh', 'pull-image.sh', 'may-use-docker.sh', 'folders.sh', 'Caddyfile', 'WEB.md']) copyFileSync(join(import.meta.dirname, name), join(CHECKOUT, 'docker', name));
writeFileSync(join(DIR, 'sync'), '#!/bin/sh\n', { mode: 0o755 });

function install(options, env = {}) {
  writeFileSync(LOG, '');
  const { status, stdout, stderr } = spawnSync('sh', [join(CHECKOUT, 'docker/install-headless.sh'), ...options], {
    encoding: 'utf8', env: { PATH: `${DIR}:${process.env.PATH}`, HOME: DIR, OCC_USUAL_FOLDERS: 'none', ...env },
  });
  return { status, stdout, stderr, calls: readFileSync(LOG, 'utf8').trim().split('\n').filter((call) => !/^(compose version|info|images? .*)$/.test(call)) };
}
const up = ({ status, stderr, calls }) => {
  assert.equal(status, 0, stderr);
  return calls.find((call) => call.includes(' up '));
};

// A new computer: Ubuntu's Docker has no Compose, and its user may not use Docker before the next login.
for (const [env, reason] of [[{ COMPOSE: '1' }, /docker-compose-v2/], [{ DENIED: 'yes' }, /restart this computer/i]]) {
  const { status, stderr, calls } = install(['--web', '--download'], env);
  assert.equal(status, 1);
  assert.match(stderr, reason);
  assert.deepEqual(calls, [], 'nothing else is tried');
}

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

// The web editor: the server first, then a new proxy in front of it.
const web = `${base} -f docker-compose.web.yml`;
for (const [options, prefix, image] of [
  [['--web'], web, '--build'],
  [['--web', '--agent', '--reuse-image'], `${agent} -f docker-compose.web.yml`, '--no-build --pull never'],
]) {
  const { status, stderr, calls } = install(options, { SERVICES: 'web' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls.filter((call) => call.includes(' up ')), [
    `${prefix} up ${image} ${rest}`,
    `${prefix} up --pull missing --detach --wait --wait-timeout 60 --no-deps --force-recreate web`,
  ]);
  assert(calls.every((call) => call.startsWith(prefix)));
}
// A proxy that has the current Caddyfile goes on, because everybody would lose the connection once more.
for (const [CADDYFILE, isNew] of [['docker/Caddyfile', false], ['docker/WEB.md', true]]) {
  const { status, stderr, calls } = install(['--web', '--reuse-image'], { SERVICES: 'web', CADDYFILE });
  assert.equal(status, 0, stderr);
  assert.equal(calls.findLast((call) => call.includes(' up ')), (
    `${web} up --pull missing --detach --wait --wait-timeout 60 --no-deps ${isNew ? '--force-recreate ' : ''}web`
  ));
}
// The image of the proxy only comes if it is missing.
assert.equal(install(['--web']).calls.filter((call) => call.startsWith('pull ')).length, 0);
assert.equal(install(['--web'], { NEW: 'yes' }).calls.filter((call) => call.startsWith('pull ')).length, 1);
assert.match(install(['--web']).stdout, /user add anna --admin/);
assert.doesNotMatch(install(['--web'], { PEOPLE: 'LOGIN  NAME' }).stdout, /user add/);
// For the installer for people: nothing that they have no use for, unless something is wrong.
const brief = install(['--web'], { OCC_BRIEF: 'yes', DOCTOR: 'warn agent' });
assert.deepEqual([brief.status, /user add|warn/.test(brief.stdout + brief.stderr)], [0, false]);
assert.match(install(['--web'], { DOCTOR: 'warn agent' }).stdout, /warn agent/);
const ill = install(['--web'], { OCC_BRIEF: 'yes', DOCTOR: 'fail fonts', ILL: '1' });
assert.equal(ill.status, 1);
assert.match(ill.stderr, /fail fonts/);
const forgotten = install([], { SERVICES: 'server\nweb' });
assert.equal(forgotten.status, 1);
assert.match(forgotten.stderr, /Add --web/);
assert(!forgotten.calls.some((call) => call.includes(' up ')), 'nothing has changed');

// The finished image gets the name that the Compose files use, and nothing is built.
{
  const { status, stderr, calls } = install(['--web', '--download'], { SERVICES: 'web' });
  assert.equal(status, 0, stderr);
  const ref = 'ghcr.io/some/app-server:1234';
  const at = calls.indexOf(`pull ${ref}`);
  assert.deepEqual(calls.slice(at, at + 3), [`pull ${ref}`, `tag ${ref} openchatcut-web:0.2.18`, `rmi ${ref}`]);
  assert.deepEqual(calls.filter((call) => call.includes(' up ')), [
    `${web} up --no-build --pull never ${rest}`,
    `${web} up --pull missing --detach --wait --wait-timeout 60 --no-deps --force-recreate web`,
  ]);
  for (const env of [{ PULL: '1' }, { ASR_MODEL: 'tiny' }]) {
    const failed = install(['--web', '--download'], env);
    assert.equal(failed.status, 1);
    assert(!failed.calls.some((call) => call.includes(' up ')), 'nothing has changed');
  }
}

// The web editor comes with the usual folders, from the first start on. Without it nobody could choose in them.
{
  const disks = join(DIR, 'disks');
  mkdirSync(disks);
  const usual = { OCC_USUAL_FOLDERS: disks, SERVICES: 'web' };
  rmSync(join(CHECKOUT, 'docker/.folders-offered'));
  install(['--reuse-image'], { ...usual, SERVICES: 'server' });
  assert(!existsSync(join(CHECKOUT, 'docker-compose.folders.yml')));
  assert.equal(up(install(['--web', '--reuse-image'], usual)), `${web} -f docker-compose.folders.yml up --no-build --pull never ${rest}`);
  assert(readFileSync(join(CHECKOUT, 'docker-compose.folders.yml'), 'utf8').includes(`source: '${disks}'`));
  rmSync(join(CHECKOUT, 'docker-compose.folders.yml'));
  // Whatever goes wrong there, the server starts.
  rmSync(join(CHECKOUT, 'docker/folders.sh'));
  assert.equal(up(install(['--web', '--reuse-image'], usual)), `${web} up --no-build --pull never ${rest}`);
}

const unknown = install(['--agent', '--network']);
assert.equal(unknown.status, 2);
assert.match(unknown.stderr, /--reuse-image.*--agent/);
assert.deepEqual(unknown.calls, ['']);
const broken = install(['--agent'], { BROKEN: '1' });
assert.equal(broken.status, 1);
assert.equal(broken.stderr.split('\n').filter(Boolean).length, 1);

// Only the added file opens the network, and neither lets anyone in.
const RESET = new yaml.Type('!reset', { kind: 'scalar', construct: () => 'reset' });
const services = (name) => yaml.load(readFileSync(join(ROOT, name), 'utf8'), { schema: yaml.DEFAULT_SCHEMA.extend([RESET]) }).services;
const read = (name) => services(name).server;
const closed = read('docker-compose.headless.yml');
const open = read('docker-compose.headless.agent.yml');
assert.equal(closed.network_mode, 'none');
assert.equal(open.network_mode, 'bridge');
assert.deepEqual([closed.ports, open.ports], [undefined, undefined]);
const [keys] = open.volumes;
assert.equal(keys.target, open.environment.OPENCHATCUT_PROVIDER_KEYS_FILE);
assert.equal(keys.read_only, true);


// With the web editor only the proxy lets anyone in. Both files and the image agree on the ports.
const { server, web: proxy } = services('docker-compose.web.yml');
assert.deepEqual([server.ports, server.network_mode], [undefined, 'reset']);
assert.deepEqual(proxy.ports.map((port) => port.replace(/\/udp$/, '').split(':').at(-1)).sort(), ['-443}', '-443}', '80']);
assert(server.command.includes('--web-origin') && server.command.includes(server.environment.OPENCHATCUT_WEB_ORIGIN));
assert.match(proxy.image, /^caddy:[\d.]+-alpine@sha256:[\da-f]{64}$/);
const caddyfile = readFileSync(join(ROOT, 'docker/Caddyfile'), 'utf8');
for (const [, name] of caddyfile.matchAll(/\{\$(\w+)\}/g)) assert(name in proxy.environment, name);
assert.match(caddyfile, /^\tadmin off$/m);
assert.match(caddyfile, /reverse_proxy server:5201\n/);
const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8');
const [, stage] = dockerfile.split(`FROM headless AS ${server.build.target}\n`);
assert.match(stage.split('\nFROM ')[0], /TCP-LISTEN:5201\S* TCP:127\.0\.0\.1:5200 & exec occ /);
// The server starts them when somebody downloads a model or a skill. Node's own image has neither.
const installed = dockerfile.split('apt-get install -y')[1].split('&& rm')[0].split(/\s+/);
for (const program of ['curl', 'git']) assert(installed.includes(program), program);

// ── What a server downloads for an update: only layers with new content ──
const stages = Object.fromEntries(dockerfile.replace(/\\\n/g, ' ').split(/^FROM /m).slice(1).map((text) => {
  const [, base, name] = /^(\S+) AS (\S+)/.exec(text);
  return [name, { base, steps: text.split('\n').filter((line) => /^(COPY|RUN) /.test(line)) }];
}));
assert.deepEqual([stages['headless-web'].base, stages.headless.base, stages.server.base], ['headless', 'server', 'system']);
for (const name of ['server', 'headless', 'headless-web']) {
  const { steps } = stages[name];
  const parts = steps.slice(steps.findIndex((step) => step.startsWith('COPY ')));
  assert.deepEqual(parts.filter((step) => !/^COPY --link .*--chown=1000:1000 /.test(step)), [], `a layer of ${name} depends on those before it`);
}
// No image without a passed check of all its parts.
assert.match(stages.checked.steps.join(), /^RUN occ doctor /);
assert(stages.headless.steps.some((step) => step.includes('--from=checked')));

// A new test or version in package.json does not install the packages again, but a new package does.
{
  const packagesFor = (changed) => {
    const [from, to] = ['from', 'to'].map((name) => mkdtempSync(join(DIR, name)));
    for (const name of ['package.json', 'package-lock.json']) {
      const content = JSON.parse(readFileSync(join(ROOT, name), 'utf8'));
      changed(content);
      if (content.packages) changed(content.packages['']);
      writeFileSync(join(from, name), JSON.stringify(content));
    }
    const { status, stderr } = spawnSync(process.execPath, [join(ROOT, 'docker/npm-packages.mjs'), from, to], { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    return ['package.json', 'package-lock.json'].map((name) => readFileSync(join(to, name), 'utf8'));
  };
  const now = packagesFor(() => {});
  assert.deepEqual(packagesFor((content) => { content.version = '9.9.9'; if (content.scripts) content.scripts['verify:new'] = 'tsx new.verify.ts'; }), now);
  assert.notDeepEqual(packagesFor((content) => { if (content.dependencies) content.dependencies.new = '1.0.0'; }), now);
  const [manifest, lock] = now.map((text) => JSON.parse(text));
  const real = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  for (const name of ['dependencies', 'devDependencies', 'overrides', 'engines']) assert.deepEqual(manifest[name], real[name]);
  assert.deepEqual(lock.packages[''].dependencies, real.dependencies);
}

console.log('install-headless.verify: options, a missing setting, the network and the layers passed');
