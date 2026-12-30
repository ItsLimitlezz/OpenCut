// docker/update-helper.sh with real repositories and a pretended Docker, whose container is a folder: what the
// web editor is told, what gets installed, and that nothing is lost when an update fails or is interrupted.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Every wait ends as soon as it can. This much is for a computer with a lot of other work.
const PATIENCE_MS = 180_000;
const root = mkdtempSync(join(tmpdir(), 'occ-update-'));
const running = new Set();
process.on('exit', () => {
  for (const { pid } of running) try { process.kill(-pid, 'SIGKILL'); } catch { /* It has ended. */ }
  rmSync(root, { recursive: true, force: true });
});

const DOCKER = `#!/bin/sh
echo "$*" >> "$HOST/docker.log"
[ ! -f "$HOST/logged-in-before" ] || [ -n "\${THROUGH_SG-}" ] || { echo 'permission denied while trying to connect' >&2; exit 1; }
case "$*" in
  info) ;;
  'manifest inspect '*) grep -qxF "$3" "$HOST/published" ;;
  *' exec -T server sh -c '*)
    [ -d "$HOST/container" ] || exit 1
    while [ "$1" != -c ]; do shift; done
    script=$(printf '%s' "$2" | sed "s#/tmp/occ-update#$HOST/container/occ-update#g")
    shift 2
    exec sh -c "$script" "$@" ;;
  *) echo "unexpected docker $*" >&2; exit 1 ;;
esac
`;
/** Stands in for the real one, which has a verify of its own. Its commit says how it ends. */
const upgrade = (ending) => `#!/bin/sh
echo "$(git rev-parse HEAD) $*" >> "$HOST/upgrades"
rm -rf "$HOST/container"
[ ! -f "$HOST/pause" ] || { rm "$HOST/pause"; sleep 60; }
mkdir "$HOST/container"
echo 'last words'
${ending}
`;

const env = {
  ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@example.com',
};
writeFileSync(env.GIT_CONFIG_GLOBAL, '');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let count = 0;
let asked = 0;
function machine() {
  const host = join(root, String(count += 1));
  const [origin, work, checkout, bin] = ['origin.git', 'work', 'checkout', 'bin'].map((name) => join(host, name));
  for (const folder of [work, bin, join(work, 'docker'), join(host, 'container')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(bin, 'docker'), DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
  writeFileSync(join(bin, 'sync'), '#!/bin/sh\n', { mode: 0o755 });
  // This user is in the group since after the login. "sg" is asked for that group with a command as one word.
  writeFileSync(join(bin, 'id'), '#!/bin/sh\ncase "$1" in -nG) echo users docker ;; *) echo ana ;; esac\n', { mode: 0o755 });
  writeFileSync(join(bin, 'sg'), '#!/bin/sh\n[ "$1 $2" = "docker -c" ] && THROUGH_SG=yes exec sh -c "$3"\n', { mode: 0o755 });
  writeFileSync(join(host, 'published'), '');
  git(host, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(work, 'init', '--quiet', '-b', 'main');
  git(work, 'remote', 'add', 'origin', origin);
  for (const name of ['update-helper.sh', 'server-image.sh']) copyFileSync(join(import.meta.dirname, name), join(work, 'docker', name));
  writeFileSync(join(work, '.gitignore'), 'docker/.update-*\n');
  /** A new commit in the repository. Returns it. */
  const commit = (title, { ending = 'exit 0', isPublished = true, files = {} } = {}) => {
    for (const [name, text] of Object.entries({ 'docker/upgrade-headless.sh': upgrade(ending), 'title.txt': title, 'settings.yml': 'a\n', ...files })) writeFileSync(join(work, name), text);
    chmodSync(join(work, 'docker/upgrade-headless.sh'), 0o755);
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', title);
    git(work, 'push', '--quiet', 'origin', 'main');
    const id = git(work, 'rev-parse', 'HEAD');
    if (isPublished) publish(id);
    return id;
  };
  const publish = (id) => writeFileSync(join(host, 'published'), `ghcr.io/some/app-server:${id}\n`, { flag: 'a' });
  const first = commit('first');
  git(host, 'clone', '--quiet', origin, checkout);
  // As on GitHub, for the name of the image, but without a network.
  git(checkout, 'config', 'remote.origin.url', 'https://github.com/Some/App.git');
  git(checkout, 'config', `url.${origin}.insteadOf`, 'https://github.com/Some/App.git');
  const folder = join(host, 'container/occ-update');
  const owner = join(folder, 'owner');
  let helper = null;
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch { // Not there yet, or replaced at this moment.
      return '';
    }
  };
  const state = () => {
    const values = {};
    for (const line of read(join(folder, 'state')).split('\n').filter(Boolean)) {
      const [, name, value] = /^(\S+) (.*)$/.exec(line);
      (values[name] ??= []).push(value);
    }
    return values;
  };
  const until = async (what, condition) => {
    for (const end = Date.now() + PATIENCE_MS; Date.now() < end && (helper?.exitCode ?? null) === null; await sleep(50)) {
      if (condition(state())) return state();
    }
    assert.fail(`${what}: ${JSON.stringify(state())}\n${read(join(host, 'docker.log'))}`);
  };
  return {
    host, checkout, origin, first, commit, publish, state, until,
    head: () => git(checkout, 'rev-parse', 'HEAD'),
    upgrades: () => read(join(host, 'upgrades')).trim().split('\n').filter(Boolean),
    owner: () => read(owner),
    calls: () => read(join(host, 'docker.log')).length,
    /** Presses the button. The answer waits until the helper has done what it does about it. */
    ask(word) {
      // The second name of the file tells when the helper took the first one away. After that and its work
      // it waits for the next word, and signs for that.
      const copy = join(host, `asked-${asked += 1}`);
      writeFileSync(copy, word);
      linkSync(copy, join(folder, 'request'));
      return () => until(`is done with "${word}"`, () => {
        const { nlink, ctimeNs } = statSync(copy, { bigint: true });
        const signed = statSync(owner, { bigint: true, throwIfNoEntry: false })?.mtimeNs ?? 0n;
        return nlink === 1n && signed > ctimeNs;
      });
    },
    start(...options) {
      helper = spawn(join(checkout, 'docker/update-helper.sh'), ['run', ...options], {
        env: { ...env, HOST: host, PATH: `${bin}:${process.env.PATH}`, OCC_UPDATE_BUILDING_SECONDS: '2' }, detached: true, stdio: 'ignore',
      });
      const mine = helper;
      running.add(mine);
      return async () => {
        running.delete(mine);
        helper = null;
        process.kill(-mine.pid, 'SIGKILL');
        await once(mine, 'exit');
      };
    },
  };
}
const isIdle = ({ phase }) => phase?.[0] === 'idle';

const cases = {
  async 'shows a new version, and installs it when asked'() {
    const server = machine();
    const stop = server.start('--agent');
    const before = await server.until('up to date', isIdle);
    assert.equal(before.installed[0].split(' ')[0], server.first);
    assert.deepEqual([before.latest, before.building, before.error], [undefined, undefined, undefined]);

    // Not offered before its image is there, and then without being asked.
    const second = server.commit('second', { isPublished: false });
    server.ask('check');
    await server.until('is being built', ({ building }) => building?.[0] === second);
    await server.ask('update')();
    assert.deepEqual([server.head(), server.upgrades()], [server.first, []]);
    server.publish(second);
    const offered = await server.until('is offered', ({ latest }) => latest);
    assert.equal(offered.latest[0].split(' ')[0], second);
    assert.deepEqual([offered.count, offered.title], [['1'], ['second']]);

    // A word that it does not know installs nothing.
    await server.ask('update; touch /tmp/no')();
    assert.deepEqual(server.upgrades(), []);
    writeFileSync(join(server.checkout, 'docker-compose.folders.yml'), '');
    server.ask('update');
    const after = await server.until('installed', (state) => isIdle(state) && state.installed[0].startsWith(second));
    assert.deepEqual([after.latest, after.error, server.head()], [undefined, undefined, second]);
    assert.deepEqual(server.upgrades(), [`${second} --web --download --agent`]);
    assert.match(readFileSync(join(server.host, 'docker.log'), 'utf8').split('\n').findLast((line) => line.includes(' exec ')), / -f docker-compose\.web\.yml -f docker-compose\.folders\.yml exec /);
    await stop();
  },

  async 'reaches Docker in a login that is older than the right to use it'() {
    const server = machine();
    writeFileSync(join(server.host, 'logged-in-before'), '');
    const stop = server.start('--agent');
    await server.until('up to date', isIdle);
    const second = server.commit('second');
    server.ask('update');
    await server.until('installed', (state) => isIdle(state) && state.installed[0].startsWith(second));
    assert.deepEqual(server.upgrades(), [`${second} --web --download --agent`]);
    await stop();
  },

  async 'follows main on a server that was installed from the branch before it'() {
    const server = machine();
    git(server.origin, 'branch', 'feat/ctd-brand', 'main');
    git(server.checkout, 'fetch', '--quiet');
    git(server.checkout, 'checkout', '--quiet', '-b', 'feat/ctd-brand', '--track', 'origin/feat/ctd-brand');
    const second = server.commit('only in main');
    const stop = server.start();
    const offered = await server.until('is offered', ({ latest }) => latest);
    assert.equal(offered.latest[0].split(' ')[0], second);
    // Also once nobody keeps the old branch.
    git(server.origin, 'branch', '-D', 'feat/ctd-brand');
    server.ask('update');
    await server.until('installed', (state) => isIdle(state) && state.installed[0].startsWith(second) && !state.error);
    await stop();
  },

  async 'goes back when the new version does not start, and keeps what was changed by hand'() {
    const server = machine();
    writeFileSync(join(server.checkout, 'settings.yml'), 'mine\n');
    const broken = server.commit('broken', { ending: 'exit 1' });
    const stop = server.start();
    await server.until('is offered', ({ latest }) => latest);
    server.ask('update');
    const failed = await server.until('failed', ({ error }) => error);
    assert.deepEqual([failed.error, failed.detail, failed.phase], [['failed'], ['last words'], ['idle']]);
    assert(failed.installed[0].startsWith(server.first) && failed.latest[0].startsWith(broken));
    assert.equal(server.head(), server.first);
    assert.equal(readFileSync(join(server.checkout, 'settings.yml'), 'utf8'), 'mine\n');

    const fixed = server.commit('fixed');
    server.ask('update');
    await server.until('the next one works', (state) => isIdle(state) && state.installed[0].startsWith(fixed) && !state.error);
    assert.equal(readFileSync(join(server.checkout, 'settings.yml'), 'utf8'), 'mine\n');
    await stop();
  },

  async 'goes on after the machine stopped in the middle'() {
    const server = machine();
    const second = server.commit('second');
    writeFileSync(join(server.host, 'pause'), '');
    const stop = server.start();
    await server.until('is offered', ({ latest }) => latest);
    server.ask('update');
    // It removes this file once it waits, a moment after it has written down that it runs.
    for (let left = 400; existsSync(join(server.host, 'pause')) && left; left -= 1) await sleep(50);
    await stop();
    mkdirSync(join(server.host, 'container'), { recursive: true });
    const stopAgain = server.start();
    await server.until('installed', (state) => isIdle(state) && state.installed[0].startsWith(second));
    assert.equal(server.upgrades().length, 2);
    await stopAgain();
  },

  async 'leaves a checkout alone that somebody changed'() {
    const server = machine();
    writeFileSync(join(server.checkout, 'settings.yml'), 'mine\n');
    server.commit('touches the same file', { files: { 'settings.yml': 'theirs\n' } });
    const stop = server.start();
    await server.until('is offered', ({ latest }) => latest);
    server.ask('update');
    await server.until('refuses', (state) => isIdle(state) && state.error?.[0] === 'own-changes');
    assert.deepEqual([server.head(), server.upgrades()], [server.first, []]);
    git(server.checkout, 'commit', '--quiet', '-am', 'mine');
    const mine = server.head();
    await server.ask('update')();
    await server.until('still refuses', (state) => isIdle(state) && state.error?.[0] === 'own-changes');
    assert.deepEqual([server.head(), server.upgrades()], [mine, []]);
    await stop();
  },

  async 'says why it cannot look, and starts again with the service'() {
    const server = machine();
    const stop = server.start();
    await server.until('up to date', isIdle);
    git(server.checkout, 'config', '--unset', `url.${server.origin}.insteadOf`);
    git(server.checkout, 'config', 'url./nowhere.insteadOf', 'https://github.com/Some/App.git');
    server.ask('check');
    await server.until('offline', ({ error }) => error?.[0] === 'offline');
    git(server.checkout, 'config', '--unset', 'url./nowhere.insteadOf');
    git(server.checkout, 'config', `url.${server.origin}.insteadOf`, 'https://github.com/Some/App.git');
    // As after the start of a machine whose network comes later: nobody has to ask again.
    await server.until('looks again by itself', (state) => isIdle(state) && !state.error);
    git(server.checkout, 'checkout', '--quiet', '--detach');
    server.ask('check');
    await server.until('no branch', ({ error }) => error?.[0] === 'no-branch');
    git(server.checkout, 'checkout', '--quiet', 'main');

    // A new container has an empty folder.
    const calls = server.calls();
    rmSync(join(server.host, 'container'), { recursive: true });
    await server.until('notices', () => server.calls() > calls);
    mkdirSync(join(server.host, 'container'));
    await server.until('is told again', isIdle);
    await stop();

    // What the first one left running in the container takes nothing away from the second.
    const owner = server.owner();
    const stopSecond = server.start();
    await server.until('the second one listens', () => server.owner() && server.owner() !== owner);
    const second = server.commit('second');
    server.ask('update');
    await server.until('installed', (state) => isIdle(state) && state.installed[0].startsWith(second));
    await stopSecond();
  },
};
await Promise.all(Object.entries(cases).map(async ([name, run]) => {
  await run().catch((error) => { throw new Error(name, { cause: error }); });
}));

// ── The name of the image, and wrong arguments ──
{
  const { checkout, first } = machine();
  const name = (url) => {
    git(checkout, 'config', 'remote.origin.url', url);
    return spawnSync(join(checkout, 'docker/server-image.sh'), [], { env, encoding: 'utf8' });
  };
  for (const url of ['https://github.com/Some/App.git', 'https://github.com/Some/App', 'git@github.com:Some/App.git', 'ssh://git@github.com/Some/App.git']) {
    assert.equal(name(url).stdout, `ghcr.io/some/app-server:${first}\n`, url);
  }
  for (const url of ['https://example.com/Some/App.git', 'https://github.com.example.com/Some/App.git', '/srv/app.git']) {
    assert.deepEqual([name(url).status, name(url).stdout], [1, ''], url);
  }
  for (const args of [[], ['now'], ['install', '--other']]) {
    assert.equal(spawnSync(join(checkout, 'docker/update-helper.sh'), args, { env }).status, 2, args.join());
  }
}
if (spawnSync('shellcheck', ['--version']).status === 0) {
  const scripts = ['update-helper.sh', 'server-image.sh'].map((name) => join(import.meta.dirname, name));
  assert.equal(spawnSync('shellcheck', scripts, { encoding: 'utf8' }).stdout, '');
}
console.log('update-helper.verify: ok');
