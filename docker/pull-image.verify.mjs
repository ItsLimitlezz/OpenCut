// docker/pull-image.sh with a pretended Docker that remembers its images: breaks of the connection, and power cuts,
// which are a note from another start of the computer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'occ-pull-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));
const [bin, log, images, note] = ['bin', 'calls', 'images', 'docker/.download-server'].map((name) => join(ROOT, name));
for (const folder of [bin, join(ROOT, 'docker')]) mkdirSync(folder);
copyFileSync(join(import.meta.dirname, 'pull-image.sh'), join(ROOT, 'docker/pull-image.sh'));
const program = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`, { mode: 0o755 });
program('docker', `case "$1 $2" in
  'images '*) cat '${images}' ;;
  'image inspect') grep -q . '${images}' && echo new-id ;;
  'pull '*)
    [ "$(grep -c '^docker pull' '${log}')" -gt "\${FAILURES-0}" ] || { echo "\${WHY-connection reset}" >&2; exit 1; }
    grep -qx new-id '${images}' || echo new-id >> '${images}' ;;
  'ps '*) echo broken-container ;;
  'rmi '*) : > '${images}' ;;
esac`);
// The note must not go before the image is on the disk.
program('sync', `[ -e '${note}' ] && echo 'the note is there' >> '${log}' || :`);

const BOOT = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
function pull({ options = [], before = [], noted, ...env } = {}) {
  writeFileSync(log, '');
  writeFileSync(images, before.map((id) => `${id}\n`).join(''));
  rmSync(note, { force: true });
  if (noted) writeFileSync(note, noted.map((line) => `${line}\n`).join(''));
  const { status, stderr } = spawnSync('sh', [join(ROOT, 'docker/pull-image.sh'), ...options, 'some/image', 'server'], {
    encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, OCC_RETRY_SECONDS: '0', ...env },
  });
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  const changes = calls.filter((call) => /^docker (pull|rm|rmi) /.test(call)).map((call) => call.replace('docker ', ''));
  return { status, stderr, calls, changes, note: existsSync(note) ? readFileSync(note, 'utf8') : undefined };
}
const PULL = 'pull some/image';
const ANEW = [PULL, 'rm --force broken-container', 'rmi --force new-id', PULL];
const ends = (result, status, changes, left) => assert.deepEqual([result.status, result.changes, result.note], [status, changes, left], result.stderr);

const plain = pull({ before: ['old-id'] });
ends(plain, 0, [PULL], undefined);
assert.deepEqual(plain.calls.slice(-2), ['sync ', 'the note is there']);

// A break of the connection ends nothing, unless it lasts. What waiting does not solve is said at once.
ends(pull({ FAILURES: '3' }), 0, Array(4).fill(PULL), undefined);
for (const [WHY, tries, text] of [['connection reset', 12, /internet connection/], ['manifest unknown: not found', 1, /five minutes/], ['no space left on device', 1, /disk is full/]]) {
  const failed = pull({ FAILURES: '99', WHY });
  ends(failed, 1, Array(tries).fill(PULL), undefined);
  assert.match(failed.stderr, text);
}

// The computer went off in the middle: what may be broken comes anew, but not what was there before.
ends(pull({ noted: ['another start', 'old-id'], before: ['old-id'] }), 0, ANEW, undefined);
ends(pull({ noted: ['another start', 'new-id'], before: ['new-id'] }), 0, [PULL], undefined);
ends(pull({ noted: ['unknown'], before: ['new-id'] }), 0, ANEW, undefined);
// Until that is done, the doubt stays, whatever happens.
ends(pull({ noted: ['another start'], FAILURES: '99' }), 1, Array(12).fill(PULL), 'another start\n');
// Only the terminal was closed.
ends(pull({ noted: [BOOT, 'old-id'] }), 0, [PULL], undefined);

ends(pull({ options: ['--if-missing'], before: ['new-id'] }), 0, [], undefined);
ends(pull({ options: ['--if-missing'] }), 0, [PULL], undefined);
ends(pull({ options: ['--if-missing'], before: ['new-id'], noted: ['another start'] }), 0, ANEW, undefined);

if (spawnSync('shellcheck', ['--version']).status === 0) {
  assert.equal(spawnSync('shellcheck', [join(import.meta.dirname, 'pull-image.sh')], { encoding: 'utf8' }).stdout, '');
}
console.log('pull-image.verify: ok');
