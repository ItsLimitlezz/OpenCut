// Disks below an approved folder, with real mounts in a namespace of its own, where nothing of this machine changes:
// a disk that goes leaves an empty folder, which must not be taken for the disk, also after a restart of the server.
import './headless/test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Disks, disksBelow, mountsIn } from './approved-disks.ts';

// ── What Linux says ──
assert.deepEqual(mountsIn([
  '24 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw',
  '90 24 0:50 / /folders/mnt/my\\040nas rw shared:7 master:2 - nfs4 nas:/a rw',
  '91 24 0:51 / /folders/mnt/two rw - cifs //nas/b rw', '',
].join('\n')), [{ at: '/', type: 'ext4' }, { at: '/folders/mnt/my nas', type: 'nfs4' }, { at: '/folders/mnt/two', type: 'cifs' }]);

const INSIDE = 'OCC_VERIFY_MOUNTS';
const namespace = ['--user', '--map-root-user', '--mount'];
if (process.env[INSIDE]) {
  const folder = process.env[INSIDE]!;
  /** As the service would be after a restart: it only knows what is on its disk. */
  let starts = 0;
  const restart = async (): Promise<typeof disksBelow> => (await import(`./approved-disks.ts?${starts += 1}`)).disksBelow;
  const mount = (name: string) => execFileSync('mount', ['-t', 'tmpfs', 'disk', join(folder, name)]);
  const unmount = (name: string) => execFileSync('umount', [join(folder, name)]);
  const state = async (disks: Disks, name: string) => [disks.isMissing(join(folder, name)), await disks.isAway(join(folder, name))];
  const [here, away] = [[false, false], [true, true]];
  for (const name of ['nas', 'nas/inner', 'plain', 'nas2']) mkdirSync(join(folder, name), { recursive: true });

  assert.deepEqual(await state(await disksBelow(folder), 'nas'), here, 'a folder like any other');
  assert.deepEqual(await state(await disksBelow(folder, ['nas']), 'nas'), away, 'docker/folders.sh knew it');
  mount('nas');
  mkdirSync(join(folder, 'nas/inner'));
  mount('nas/inner');
  const disks = await disksBelow(folder);
  for (const name of ['nas', 'nas/inner', 'plain', 'nas2', 'not there']) assert.deepEqual(await state(disks, name), here, name);
  assert.deepEqual(['nas/inner/x', 'nas/x', 'nas2/x'].map((name) => disks.typeOf(join(folder, name)) === 'tmpfs'), [true, true, false]);

  // It goes, and neither this process nor the next one takes the empty folder for it.
  unmount('nas/inner');
  unmount('nas');
  for (const look of [disksBelow, await restart()]) {
    const later = await look(folder);
    for (const name of ['nas', 'nas/inner']) assert.deepEqual(await state(later, name), away, name);
    for (const name of ['plain', 'nas2']) assert.deepEqual(await state(later, name), here, name);
  }
  mount('nas');
  assert.deepEqual(await state(await (await restart())(folder), 'nas'), here, 'it is back');
  assert.deepEqual(await state(await disksBelow(folder), 'nas/inner'), away, 'this one is not');
  unmount('nas');

  // A damaged memory does not stop anything, and what comes later is kept again.
  const memory = join(homedir(), '.openchatcut/approved-disks.json');
  writeFileSync(memory, '["/half');
  const { error } = console;
  console.error = () => {};
  const forgetful = await restart();
  assert.deepEqual(await state(await forgetful(folder), 'nas'), here);
  console.error = error;
  mount('nas');
  await forgetful(folder);
  assert.deepEqual(JSON.parse(readFileSync(memory, 'utf8')), [join(folder, 'nas')]);

  // Many disks that do not answer: each is given up, and this process can still read files meanwhile.
  const silent = Array.from({ length: 6 }, (_, index) => `silent${index}`);
  for (const name of silent) {
    mkdirSync(join(folder, name));
    mount(name);
  }
  mkdirSync(join(folder, 'bin'));
  writeFileSync(join(folder, 'bin/stat'), '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${join(folder, 'bin')}:${PATH}`;
  const asked = await disksBelow(folder);
  let answered = 0;
  const all = silent.map((name) => asked.isAway(join(folder, name)).then((isAway) => { answered += 1; return isAway; }));
  await readFile(memory);
  assert.equal(answered, 0, 'reading a file did not wait for them');
  assert.deepEqual(await Promise.all(all), silent.map(() => true));
  process.env.PATH = PATH;
  assert.equal(await asked.isAway(join(folder, silent[0]!)), false);
  process.exit();
}

if (spawnSync('unshare', [...namespace, 'true']).status === 0) {
  const folder = mkdtempSync(join(tmpdir(), 'occ-disks-'));
  try {
    const { status } = spawnSync('unshare', [...namespace, process.execPath, ...process.execArgv, import.meta.filename], { stdio: 'inherit', env: { ...process.env, [INSIDE]: folder } });
    assert.equal(status, 0);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  console.log('approved-disks.verify: ok');
} else {
  console.log('approved-disks.verify: ok, but this machine lets nobody mount something in a namespace, so only the list of mounts was checked');
}
