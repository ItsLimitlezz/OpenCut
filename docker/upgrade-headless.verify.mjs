// docker/upgrade-headless.sh against a pretended Docker: a command of that name first on PATH that
// keeps images, one container and a library in a file. What counts is which version runs in the end
// and what is in the library. Also checks what docker-compose.headless.yml promises the script.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

const root = mkdtempSync(join(tmpdir(), 'occ-upgrade-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
const compose = yaml.load(readFileSync(join(import.meta.dirname, '../docker-compose.headless.yml'), 'utf8'));

// ── The compose file ──
const { server } = compose.services;
assert.equal(server.image, 'openchatcut-headless:${OCC_IMAGE_TAG:-0.2.18}');
assert(server.volumes.includes('${OCC_BACKUP_DIR:-server-backup}:/backup') && 'server-backup' in compose.volumes);
assert(server.volumes.includes('${OCC_DATA_DIR:-server-data}:/home/node/.openchatcut') && 'server-data' in compose.volumes);
assert.deepEqual(server.logging, { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '5' } });
{
  let answers;
  const service = createServer((req, res) => res.writeHead(answers[req.url] ?? 404).end()).listen(0, '127.0.0.1');
  await once(service, 'listening');
  const port = String(service.address().port);
  const [kind, node, flag, code] = server.healthcheck.test;
  assert.deepEqual([kind, node, flag], ['CMD', 'node', '-e']);
  const healthy = async (given) => {
    answers = given;
    const probe = spawn(process.execPath, [flag, code.replace('5199', port)], { stdio: 'ignore' });
    return (await once(probe, 'exit'))[0] === 0;
  };
  assert.equal(await healthy({ '/readyz': 200, '/healthz': 200 }), true);
  assert.equal(await healthy({ '/readyz': 503, '/healthz': 200 }), false, 'alive is not ready');
  assert.equal(await healthy({ '/healthz': 200 }), true, 'an older image has no /readyz');
  assert.equal(await healthy({}), false);
  service.close();
  service.closeAllConnections();
  assert.equal(await healthy({}), false, 'nothing listens');
}

// ── The pretended Docker ──
const DOCKER = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const file = process.env.FAKE_DOCKER;
const world = JSON.parse(readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const save = () => writeFileSync(file, JSON.stringify(world));
/** Like the image store of a new Docker: what loses its last name is gone, even if a container uses it. */
const name = (tag, id) => {
  tags[tag] = id;
  for (const image of Object.keys(images)) if (!Object.values(tags).includes(image)) delete images[image];
};
const fail = (message) => { save(); console.error('fake docker: ' + message); process.exit(1); };
const { images, tags, container, library, backups } = world;
const TAG = 'openchatcut-headless:0.2.18';
const PROJECT = process.env.COMPOSE_PROJECT_NAME ?? 'openchatcut-headless';
const imageOf = (name) => images[name] ? name : tags[name] ?? fail('no such image ' + name);
const start = () => {
  const { format, broken } = images[container.image];
  if (library.format > format) broken || fail('the service refuses a newer library');
  if (library.halfRestored) fail('the service refuses a half restored library');
  container.running = true;
  if (format > library.format) Object.assign(library, { format, edits: [...library.edits, 'migrated'] });
  container.health = broken ? 'unhealthy' : 'healthy';
};
const occ = (image, [command, sub, ...rest]) => {
  if (!images[image].tools) fail('unknown command ' + command);
  if (command === 'where' && world.failWhere) fail('no space left on device');
  if (command === 'where') return console.log(JSON.stringify({ rootDir: '/library', libraryFormat: library.format, isMoving: Boolean(world.isMoving), isMoved: Boolean(world.isMoved) }, null, 2));
  if (command === 'backup' && sub === 'create') {
    if (world.failBackup && !--world.failBackup) fail('the backup disk is full');
    const id = 'backup-' + (Object.keys(backups).length + 1);
    backups[id] = structuredClone(library);
    return console.log(JSON.stringify({ version: 1, id, files: [{ path: 'x' }] }, null, 2));
  }
  if (command === 'backup' && sub === 'restore') {
    if (container.running) fail('the library is in use');
    if (!rest.includes('--replace') || !rest.includes('--keep-keys')) fail('the library is not empty');
    // The database comes back before the restore has ended.
    world.library = { ...backups[rest[0]], replaced: library.replaced ?? library.edits, halfRestored: true };
    save();
    step('restoring');
    delete world.library.halfRestored;
    return;
  }
  fail('unexpected occ ' + command);
};
/** Dies here together with the script that called it, as in a power cut or after Ctrl-C. */
const step = (name) => {
  if (world.killAt !== name) return;
  delete world.killAt;
  save();
  process.kill(0, world.signal ?? 'SIGKILL');
};
const agent = args.includes('docker-compose.headless.agent.yml');
const line = args.join(' ').replace(/^compose( -f \\S+)+/, 'compose');
appendFileSync(file + '.log', line + '\\n');
appendFileSync(file + '.files', (args.join(' ').match(/ -f \\S+/g) ?? ['']).join('') + '\\n');
const [first, second] = args;
if (first === 'info') process.exit(0);
if (first === 'tag') name(args[2], imageOf(second));
else if (first === 'rmi') {
  for (const tag of args.slice(1)) delete tags[tag];
  for (const image of Object.keys(images)) if (!Object.values(tags).includes(image)) delete images[image];
} else if (first === 'ps') world.failPs ? fail('no answer') : console.log([PROJECT, ...world.neighbours ?? []].join('\\n'));
else if (first === 'start') container.running || start();
else if (first === 'inspect' && args.includes('{{json .Config.Env}}')) console.log(JSON.stringify(['HOME=/home/node', ...container.agent ? ['OPENCHATCUT_PROVIDER_KEYS_FILE=/run/secrets/provider-keys.env'] : []]));
else if (line.startsWith('image inspect --format {{json')) console.log(JSON.stringify(images[args.at(-1)].env ?? []));
else if (first === 'inspect') console.log(container.image);
else if (line.startsWith('image inspect')) console.log(imageOf(args.at(-1)));
else if (line === 'compose version') console.log('v2.24');
else if (line === 'compose config --quiet');
else if (line === 'compose config --images server') console.log(TAG);
else if (first === 'run') world.failMount && fail('not a shared or slave mount');
else if (line === 'compose config') console.log('name: ' + PROJECT + '\\nservices:\\n  server:\\n    container_name: other\\nnetworks:\\n  default:\\n    name: ' + PROJECT + '_default');
else if (line === 'pull caddy') world.failPull && fail('not found');
else if (first === 'pull') {
  if (world.failBuild) fail('no such image');
  images[world.checkout.id] = world.checkout;
  name(second, world.checkout.id);
} else if (line === 'compose build server') {
  step('build');
  if (world.failBuild) fail('npm ci failed');
  images[world.checkout.id] = world.checkout;
  name(TAG, world.checkout.id);
} else if (line === 'compose stop server') {
  if (container) Object.assign(container, { running: false, health: '' });
  save();
  step('stop');
} else if (line === 'compose ps --all --format {{.Service}}') console.log(world.web ? 'server\\nweb' : 'server');
else if (line === 'compose config --images web') console.log('caddy');
else if (line === 'image inspect caddy') fail('No such image');
else if (line === 'images --no-trunc --quiet');
else if (line.startsWith('compose up') && line.endsWith('--no-deps --force-recreate web')) world.web = container.image;
else if (line.startsWith('compose exec -T server sh -c')) console.log('The web editor is at https://edit.example');
else if (line === 'compose exec -T server occ user list') console.log('LOGIN  NAME');
else if (line.startsWith('compose ps --all')) console.log('openchatcut-headless-server-run-1f\\n' + (container ? 'openchatcut-headless-server-1' : ''));
else if (line.startsWith('compose ps')) console.log(container?.running ? container.health : '');
else if (line.startsWith('compose run --rm --no-deps -T --entrypoint sh server -c cat')); // Nobody has moved the library.
else if (line.startsWith('compose run --rm --no-deps -T server')) occ(imageOf(TAG), args.slice(args.indexOf('server') + 1));
else if (line.startsWith('compose up')) {
  if (!line.includes('--no-build')) fail('this would build again');
  const image = imageOf(TAG);
  if (world.failUp) fail('no space left on device');
  world.container = { image, agent, running: false, health: '' };
  save();
  step('up');
  Object.assign(container, world.container);
  world.container = container;
  start();
  save();
  step('started');
  if (container.health !== 'healthy') fail('container is unhealthy');
} else if (line === 'compose logs --tail 20 server') console.log('the log of ' + container.image);
else if (line === 'compose exec -T server occ doctor') container.health === 'healthy' || fail('not running');
else fail('unexpected ' + line);
save();
`;

const OLD = { id: 'sha256:old', format: 1, tools: false };
const NEW = { id: 'sha256:new', format: 2, tools: true };
const PREVIOUS = 'openchatcut-headless:previous-openchatcut-headless';

let count = 0;
/** A server with version OLD on it, and a checkout of another one. */
function serverWith(changes = {}, shared = undefined) {
  const folder = join(root, String(count += 1));
  const bin = join(folder, 'bin');
  mkdirSync(join(folder, 'docker'), { recursive: true });
  mkdirSync(bin);
  const home = `${folder}-home`;
  mkdirSync(home);
  for (const name of ['upgrade-headless.sh', 'install-headless.sh', 'server-image.sh', 'pull-image.sh', 'may-use-docker.sh', 'folders.sh']) {
    copyFileSync(join(import.meta.dirname, name), join(folder, 'docker', name));
  }
  writeFileSync(join(folder, 'docker-compose.headless.yml'), '');
  writeFileSync(join(bin, 'docker'), DOCKER);
  // Time passes, and a container that was starting is ready.
  writeFileSync(join(bin, 'sleep'), `#!/bin/sh\nsed -i 's/"starting"/"healthy"/' "$FAKE_DOCKER"\n`);
  writeFileSync(join(bin, 'git'), '#!/bin/sh\ncase "$1" in config) echo https://github.com/Some/App.git ;; *) echo 1234 ;; esac\n');
  writeFileSync(join(bin, 'sync'), '#!/bin/sh\n'); // The real one waits for everything else on this computer, too.
  for (const name of ['docker', 'sleep', 'git', 'sync']) chmodSync(join(bin, name), 0o755);
  const file = shared ?? join(folder, 'world.json');
  const world = () => JSON.parse(readFileSync(file, 'utf8'));
  const change = (values) => writeFileSync(file, JSON.stringify({ ...world(), ...values }));
  if (!shared) writeFileSync(file, JSON.stringify({
    images: { [OLD.id]: OLD },
    tags: { 'openchatcut-headless:0.2.18': OLD.id },
    container: { image: OLD.id, running: true, health: 'healthy' },
    library: { format: 1, edits: ['first'] },
    backups: {},
    checkout: NEW,
    ...changes,
  }));
  return {
    folder,
    home,
    world,
    change,
    edit: (text) => change({ library: { ...world().library, edits: [...world().library.edits, text] } }),
    files: () => readFileSync(`${file}.files`, 'utf8').split('\n').map((files) => files.trim()).filter(Boolean),
    log: () => readFileSync(`${file}.log`, 'utf8').trim().split('\n'),
    file,
    pending: () => existsSync(join(folder, 'docker/.upgrade-state')),
    /** What the last upgrade remembered. With a text, puts it back. */
    state: (text) => (text === undefined ? readFileSync(join(folder, 'docker/.upgrade-state'), 'utf8') : writeFileSync(join(folder, 'docker/.upgrade-state'), text)),
    /** In a process group of its own, so that the pretended Docker can kill all of it. */
    async run(...args) {
      const env = typeof args[0] === 'object' ? args.shift() : {};
      const script = spawn(join(folder, 'docker/upgrade-headless.sh'), args, {
        cwd: root, detached: true, env: { PATH: `${bin}:${process.env.PATH}`, FAKE_DOCKER: file, HOME: home, OCC_USUAL_FOLDERS: world().disks ?? 'none', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      for (const stream of [script.stdout, script.stderr]) stream.on('data', (text) => { output += text; });
      const [code, signal] = await once(script, 'close');
      return { code: code ?? signal, output };
    },
  };
}
/** Another checkout on the same Docker. The pretended one knows only one container, so the test puts back the first. */
const serverBeside = ({ file }) => serverWith({}, file);
/** Which version runs, whether it is ready, and what is in the library. */
const outcome = ({ world }) => {
  const { container, library, tags } = world();
  assert.equal(tags['openchatcut-headless:0.2.18'], container.image, 'the next start would take another version');
  return [container.image, container.running && container.health, library.format, library.edits.join()];
};
const ON_OLD = [OLD.id, 'healthy', 1, 'first'];
const ON_NEW = [NEW.id, 'healthy', 2, 'first,migrated'];

// ── An upgrade that works, and going back later ──
{
  const host = serverWith();
  const { code, output } = await host.run();
  assert.equal(code, 0, output);
  assert.match(output, /new version is running.*--rollback/);
  assert.deepEqual(outcome(host), ON_NEW);
  assert.equal(host.world().tags[PREVIOUS], OLD.id);
  const [firstBackup, stop, secondBackup] = ['backup create', 'compose stop', 'backup create'].reduce((found, text) => (
    [...found, host.log().findIndex((line, index) => line.includes(text) && index > (found.at(-1) ?? -1))]
  ), []);
  assert(firstBackup > 0 && stop > firstBackup && secondBackup > stop, 'one backup while it runs, one once nothing changes');
  const down = host.log().slice(stop, host.log().findIndex((line) => line.startsWith('compose up')));
  assert.equal(down.filter((line) => line.startsWith('compose run')).length, 1, 'nobody can work meanwhile, so only that backup');

  // The same version again is no upgrade, and must not forget the way back.
  const again = await host.run();
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /installed already/);
  assert.deepEqual(outcome(host), ON_NEW);

  // Neither must an upgrade that comes to nothing.
  host.change({ checkout: { ...NEW, id: 'sha256:third' }, failBackup: 1 });
  assert.equal((await host.run()).code, 1);
  assert.deepEqual(outcome(host), ON_NEW);

  host.edit('later');
  const back = await host.run('--rollback');
  assert.equal(back.code, 0, back.output);
  assert.match(back.output, /Later changes are not in it/);
  assert.deepEqual(outcome(host), ON_OLD);
  assert.deepEqual(host.world().library.replaced, ['first', 'migrated', 'later']);
  const twice = await host.run('--rollback');
  assert.deepEqual([twice.code, twice.output], [1, 'There is no upgrade to go back from.\n']);
  assert.deepEqual(outcome(host), ON_OLD);
}

// Files in a folder that was chosen in Settings: a version that does not know this must not start beside them.
{
  const host = serverWith();
  await host.run();
  for (const [changes, reason] of [[{ isMoving: true }, /is moving its files/], [{ isMoving: false, isMoved: true }, /only knows the own disk/]]) {
    host.change(changes);
    const { code, output } = await host.run('--rollback');
    assert.equal(code, 1);
    assert.match(output, reason);
    assert.deepEqual(outcome(host), ON_NEW, 'it goes on');
  }
  const { images } = host.world();
  host.change({ images: { ...images, [OLD.id]: { ...OLD, env: ['OPENCHATCUT_DEFAULT_DATA_DIR=/library'] } } });
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), ON_OLD);
}

// A version that writes the library in the same way: going back keeps every edit.
{
  const host = serverWith({ checkout: { ...NEW, format: 1 } });
  assert.equal((await host.run()).code, 0);
  host.edit('later');
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), [OLD.id, 'healthy', 1, 'first,later']);
  assert(!host.log().some((line) => line.includes('restore')));
}

// With the web editor: every step uses its file too, and nobody can forget it.
{
  const host = serverWith({ web: OLD.id });
  const forgotten = await host.run();
  assert.equal(forgotten.code, 1);
  assert.match(forgotten.output, /Add --web/);
  assert.deepEqual(outcome(host), ON_OLD);

  const before = host.files().length;
  const { code, output } = await host.run('--web', '--agent');
  assert.equal(code, 0, output);
  assert.match(output, /upgrade-headless\.sh --rollback --agent --web\n/);
  assert.deepEqual(outcome(host), ON_NEW);
  assert.equal(host.world().web, NEW.id, 'the proxy starts after the new server');
  const all = '-f docker-compose.headless.yml -f docker-compose.headless.agent.yml -f docker-compose.web.yml';
  assert.deepEqual([...new Set(host.files().slice(before))], [all]);
  assert.equal((await host.run('--rollback', '--web', '--agent')).code, 0);
  assert.deepEqual([...outcome(host), host.world().web], [...ON_OLD, OLD.id]);

  // The approved folders come along, also on the way back.
  writeFileSync(join(host.folder, 'docker-compose.folders.yml'), '');
  for (const args of [[], ['--rollback']]) {
    const start = host.files().length;
    assert.equal((await host.run('--web', '--agent', ...args)).code, 0);
    assert(host.log().some((line) => line.includes('server backup create')));
    assert.deepEqual([...new Set(host.files().slice(start))], [`${all} -f docker-compose.folders.yml`]);
  }

  const offline = serverWith({ web: OLD.id, failPull: true });
  assert.match((await offline.run('--web')).output, /could not be downloaded[^]*stays as it was/);
  assert.deepEqual(outcome(offline), ON_OLD);
}

// The usual folders come with the first version that knows them, also if that one does not start and the previous one
// has to run with them. A folder that Docker cannot mount stands in the way of neither.
{
  const disks = join(root, 'disks');
  mkdirSync(disks);
  const web = '-f docker-compose.headless.yml -f docker-compose.web.yml';
  const approved = (host) => { try { return readFileSync(join(host.folder, 'docker-compose.folders.yml'), 'utf8'); } catch { return ''; } };
  const started = (host) => readFileSync(join(host.folder, 'world.json.files'), 'utf8').split('\n')[
    host.log().findLastIndex((line) => line.startsWith('compose up') && line.endsWith(' server'))].trim();

  const host = serverWith({ web: OLD.id, disks, checkout: { ...NEW, broken: true } });
  assert.equal((await host.run('--web')).code, 1);
  assert.deepEqual(outcome(host), ON_OLD);
  assert(approved(host).includes(`source: '${disks}'`) && approved(host).includes(`source: '${host.home}/CTD Projects'`));
  assert.equal(started(host), `${web} -f docker-compose.folders.yml`, 'the previous version has them, too');
  // What somebody takes away stays away with the next version.
  const taken = spawnSync(join(host.folder, 'docker/folders.sh'), ['remove', disks], { env: { PATH: `${join(host.folder, 'bin')}:${process.env.PATH}`, FAKE_DOCKER: join(host.folder, 'world.json') }, encoding: 'utf8' });
  assert.equal(taken.status, 0, taken.stderr);
  host.change({ checkout: NEW });
  assert.equal((await host.run('--web')).code, 0);
  assert.deepEqual(outcome(host), ON_NEW);
  assert(!approved(host).includes(disks) && approved(host).includes('/CTD Projects'));

  const refusing = serverWith({ web: OLD.id, disks, failMount: true });
  const { code, output } = await refusing.run('--web');
  assert.equal(code, 0, output);
  assert.match(output, /Docker cannot give .*disks to the server/);
  assert.deepEqual([...outcome(refusing), approved(refusing), started(refusing)], [...ON_NEW, '', web]);
}

// The finished image from GitHub instead of a build. Its own name does not stay, or it would keep every version.
{
  const host = serverWith();
  const { code, output } = await host.run('--download');
  assert.equal(code, 0, output);
  assert.deepEqual(outcome(host), ON_NEW);
  assert(host.log().includes('pull ghcr.io/some/app-server:1234') && !host.log().includes('compose build server'));
  assert.deepEqual(Object.keys(host.world().tags).sort(), ['openchatcut-headless:0.2.18', PREVIOUS]);
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), ON_OLD);

  const missing = serverWith({ failBuild: true });
  assert.match((await missing.run('--download')).output, /could not be downloaded[^]*stays as it was/);
  assert.deepEqual(outcome(missing), ON_OLD);
}

// ── Two servers on one computer ──
// Each keeps the image that it can go back to, although both images have the same name.
{
  const host = serverWith({ neighbours: ['second'] });
  const first = await host.run();
  assert.equal(first.code, 0, first.output);
  const { container, library, tags } = host.world();
  // The other one, on the same Docker, goes from the version that is new here to a third one.
  host.change({ checkout: { ...NEW, id: 'sha256:third' }, neighbours: ['openchatcut-headless'] });
  assert.equal((await serverBeside(host).run({ COMPOSE_PROJECT_NAME: 'second' })).code, 0);
  assert.equal(host.world().tags['openchatcut-headless:previous-second'], NEW.id);
  assert.equal(host.world().tags[PREVIOUS], OLD.id);
  host.change({ container, library, tags: { ...host.world().tags, 'openchatcut-headless:0.2.18': tags['openchatcut-headless:0.2.18'] } });
  const back = await host.run('--rollback');
  assert.equal(back.code, 0, back.output);
  assert.deepEqual(outcome(host), ON_OLD);
}

// An upgrade by an older script called its image just "previous". Going back from it still works, and the name
// goes with the next upgrade, unless another server may need it or nobody can tell.
for (const [changes, stays] of [[{}, false], [{ neighbours: ['second'] }, true], [{ failPs: true }, true]]) {
  const host = serverWith(changes);
  assert.equal((await host.run()).code, 0);
  const { [PREVIOUS]: old, ...tags } = host.world().tags;
  host.change({ tags: { ...tags, 'openchatcut-headless:previous': old } });
  const before = host.world();
  const state = host.state();
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), ON_OLD);

  host.change({ ...before, checkout: { ...NEW, id: 'sha256:third' } });
  host.state(state);
  const next = await host.run();
  assert.equal(next.code, 0, next.output);
  assert.equal(host.world().tags[PREVIOUS], NEW.id);
  assert.equal('openchatcut-headless:previous' in host.world().tags, stays);
  assert.equal(OLD.id in host.world().images, stays);
}

// ── A new version that never becomes ready ──
for (const format of [1, 2]) {
  const host = serverWith({ checkout: { ...NEW, format, broken: true } });
  const { code, output } = await host.run();
  assert.equal(code, 1);
  assert.match(output, /the log of sha256:new[^]*did not become ready[^]*previous version is running again/);
  assert.deepEqual(outcome(host), ON_OLD);
  assert.equal(host.pending(), false);

  host.change({ checkout: { ...NEW, id: 'sha256:fixed' } });
  assert.equal((await host.run()).code, 0);
  assert.deepEqual(outcome(host), ['sha256:fixed', ...ON_NEW.slice(1)]);
}

// ── Failures before the switch leave the installed version alone ──
for (const [what, changes] of Object.entries({
  'The build failed': { failBuild: true },
  'The backup failed': { failBackup: 1 },
  'The backup failed.': { failBackup: 2 },
  'The library cannot be read': { failWhere: true },
})) {
  const host = serverWith(changes);
  const { code, output } = await host.run();
  assert.equal(code, 1);
  assert(output.includes(what) && output.includes('stays as it was') && !output.includes('not finished'), output);
  assert.deepEqual(outcome(host), ON_OLD);
  assert(!host.log().some((line) => line.startsWith('compose up')), 'its container was replaced');
  if (changes.failBackup !== 2) assert(!host.log().includes('compose stop server'), 'it was stopped');
}

// ── Killed in the middle, then run again ──
for (const [killAt, broken] of [
  ['build', false], ['stop', false], ['up', false], ['started', false], ['started', true], ['restoring', true],
]) {
  const host = serverWith({ killAt, checkout: { ...NEW, broken } });
  assert.equal((await host.run()).code, 'SIGKILL', killAt);
  const { code, output } = await host.run();
  assert.equal(code, broken ? 1 : 0, `${killAt}: ${output}`);
  assert.deepEqual(outcome(host), broken ? ON_OLD : ON_NEW, killAt);
  if (broken) assert.equal(host.pending(), false);
  else {
    assert.equal((await host.run('--rollback')).code, 0);
    assert.deepEqual(outcome(host), ON_OLD, `${killAt}, then back`);
  }
}

// After a power cut the new version comes up by itself. If it is only starting yet, it gets the time.
{
  const host = serverWith({ killAt: 'started' });
  await host.run();
  host.change({ container: { ...host.world().container, health: 'starting' } });
  host.edit('later');
  assert.equal((await host.run()).code, 0);
  assert.deepEqual(outcome(host), [NEW.id, 'healthy', 2, 'first,migrated,later']);
}

// Killed while it goes back later, then told so again.
{
  const host = serverWith();
  await host.run();
  host.change({ killAt: 'restoring' });
  assert.equal((await host.run('--rollback')).code, 'SIGKILL');
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), ON_OLD);
}

// If even going back fails, it says what to do, and the next run does the rest.
{
  const host = serverWith();
  await host.run();
  host.change({ failUp: true });
  const { code, output } = await host.run('--rollback');
  assert.equal(code, 1);
  assert.match(output, /not finished.*run this again/);
  host.change({ failUp: false });
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), ON_OLD);
}

// If nobody can look at the format, that is no reason to put back an old library.
{
  const host = serverWith({ checkout: { ...NEW, format: 1 } });
  await host.run();
  host.edit('later');
  host.change({ failWhere: true });
  const { code, output } = await host.run('--rollback');
  assert.equal(code, 1);
  assert.match(output, /not finished.*run this again/);
  host.change({ failWhere: false });
  assert.equal((await host.run('--rollback')).code, 0);
  assert.deepEqual(outcome(host), [OLD.id, 'healthy', 1, 'first,later']);
}

// A previous version that did not work either is no obstacle to one that does.
{
  const host = serverWith({
    images: { [OLD.id]: { ...OLD, broken: true } }, container: { image: OLD.id, running: true, health: 'unhealthy' }, checkout: { ...NEW, broken: true },
  });
  const { code, output } = await host.run();
  assert.equal(code, 1);
  assert.match(output, /installed again, but it is not ready either/);
  assert.deepEqual(outcome(host), [OLD.id, 'unhealthy', 1, 'first']);
  host.change({ checkout: { ...NEW, id: 'sha256:fixed' } });
  assert.equal((await host.run()).code, 0);
  assert.deepEqual(outcome(host), ['sha256:fixed', ...ON_NEW.slice(1)]);
}

// Ctrl-C while the service is stopped, before and after the switch, says so.
for (const killAt of ['stop', 'started']) {
  const host = serverWith({ killAt, signal: 'SIGINT' });
  const { code, output } = await host.run();
  assert.equal(code, 1, killAt);
  assert.match(output, /not finished.*run this again/);
  assert.equal((await host.run()).code, 0);
  assert.deepEqual(outcome(host), ON_NEW);
}

// The agent stays on through an upgrade and back, and nobody switches it off by forgetting the option.
{
  const host = serverWith({ container: { image: OLD.id, agent: true, running: true, health: 'healthy' } });
  for (const args of [[], ['--rollback']]) {
    const { code, output } = await host.run(...args);
    assert.equal(code, 1);
    assert.match(output, /Add --agent/);
    assert.deepEqual([outcome(host), host.world().container.agent], [ON_OLD, true]);
  }
  const { code, output } = await host.run('--agent');
  assert.equal(code, 0, output);
  assert.match(output, /--rollback --agent$/m);
  assert.deepEqual([outcome(host), host.world().container.agent], [ON_NEW, true]);
  assert.equal((await host.run('--rollback', '--agent')).code, 0);
  assert.deepEqual([outcome(host), host.world().container.agent], [ON_OLD, true]);
}

// ── Nothing to upgrade, and wrong arguments ──
{
  const host = serverWith({ container: null });
  const { code, output } = await host.run();
  assert.equal(code, 1);
  assert.match(output, /No version is installed.*install-headless/);
  assert.equal((await host.run('--help')).code, 2);
  assert.equal((await serverWith().run('--rollback')).code, 1);
}

if (spawnSync('shellcheck', ['--version']).status === 0) {
  const { stdout } = spawnSync('shellcheck', [join(import.meta.dirname, 'upgrade-headless.sh')], { encoding: 'utf8' });
  assert.equal(stdout, '');
}

console.log('upgrade-headless.verify: ok');
