// Which files are taken for originals that are no longer where they were.
import { refused, TEST_ROOT, writeWav } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import fs, { cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { uploadDir } from '../media-dir.ts';
import { recordedMediaSource, registerMediaReference, resolveMediaReference, writeMediaReference } from '../media-references.ts';
import { sha256File } from '../../shared/node-content-hash.ts';
import { relinkMedia } from './relink.ts';
import { occ } from './test-occ.ts';

const camera = join(TEST_ROOT, 'camera');
const disk = join(TEST_ROOT, 'disk');
const folder = join(disk, 'old', 'shoot');
for (const path of [camera, folder, uploadDir()]) mkdirSync(path, { recursive: true });
const search = (apply = false, acceptUnverified = false) => relinkMedia({ folder: disk, apply, acceptUnverified });
const source = (name: string) => resolveMediaReference(uploadDir(), name);

// Imported with a checksum, by an older version without one, and even without a size. One is still in its place.
for (const [index, name] of ['known', 'lost', 'old', 'oldest', 'stays'].entries()) {
  const path = join(camera, `${name}.wav`);
  writeWav(path, 0.5 + index / 10, index + 1);
  await registerMediaReference(uploadDir(), `${name}.wav`, path, name === 'old' ? undefined : await sha256File(path));
}
await writeMediaReference(uploadDir(), 'oldest.wav', { sourcePath: join(camera, 'oldest.wav') });
renameSync(join(camera, 'known.wav'), join(folder, 'renamed.wav'));
for (const name of ['old', 'oldest']) renameSync(join(camera, `${name}.wav`), join(folder, `${name}.wav`));
// The right name and size, but not the content.
const wrong = readFileSync(join(camera, 'lost.wav'));
wrong[1000]! ^= 1;
writeFileSync(join(folder, 'lost.wav'), wrong);
rmSync(join(camera, 'lost.wav'));
cpSync(join(folder, 'renamed.wav'), join(folder, 'known.wav'));
const same = readFileSync(join(folder, 'known.wav'));
same[1000]! ^= 1;
writeFileSync(join(folder, 'known.wav'), same); // Tried first, because it has the name.

const lost = { name: 'lost.wav', sourcePath: join(camera, 'lost.wav') };
const known = { name: 'known.wav', sourcePath: join(camera, 'known.wav'), path: join(folder, 'renamed.wav') };
const [old, oldest] = ['old', 'oldest'].map((name) => ({ name: `${name}.wav`, sourcePath: join(camera, `${name}.wav`) }));
const byName = <T extends { readonly name: string }>(list: readonly T[]) => [...list].sort((left, right) => (left.name < right.name ? -1 : 1));

// Nothing is written until it is told to.
{
  const { found, unverified, notFound, applied } = await search();
  assert.deepEqual([found, notFound, applied], [[known], [lost], false]);
  assert.deepEqual(byName(unverified), [{ ...old, candidates: [join(folder, 'old.wav')] }, { ...oldest, candidates: [join(folder, 'oldest.wav')] }]);
  for (const name of ['known', 'lost', 'old', 'oldest']) assert.equal(source(`${name}.wav`), null);
}
{
  const { found, unverified } = await search(true);
  assert.deepEqual([found, unverified.length], [[known], 2]);
  assert.equal(source('known.wav'), known.path);
  assert.equal(source('old.wav'), null);
  assert.equal(source('stays.wav'), join(camera, 'stays.wav'));
}
// With the word of the operator. From then on their checksum is known. Of two files, nobody can tell which it is.
{
  cpSync(join(folder, 'oldest.wav'), join(disk, 'oldest.wav'));
  const { found, unverified } = await search(true, true);
  assert.deepEqual(found, [{ ...old, path: join(folder, 'old.wav') }]);
  assert.deepEqual(unverified.map(({ candidates }) => [...candidates].sort()), [[join(disk, 'oldest.wav'), join(folder, 'oldest.wav')].sort()]);
  assert.equal(recordedMediaSource(uploadDir(), 'old.wav')!.sha256, await sha256File(join(folder, 'old.wav')));
}
await refused(relinkMedia({ folder: join(disk, 'nothing'), apply: false, acceptUnverified: false }), 'invalid_request', /not a folder/);

// The command ends with an error while something is missing, so that a script notices.
{
  const looked = await occ(['media', 'relink', disk]);
  assert.deepEqual([looked.status, looked.result.applied, looked.result.notFound], [0, false, [lost]]);
  assert.equal((await occ(['media', 'relink', disk, '--apply'])).status, 1);
  assert.equal((await occ(['media', 'relink'])).status, 2);
}

// Another file has taken the path of the original, and that one is in a folder with very many files.
{
  const path = join(camera, 'A001.wav');
  const full = join(disk, 'full', 'A001.wav');
  mkdirSync(dirname(full), { recursive: true });
  writeWav(full, 0.5, 9);
  cpSync(full, path);
  await registerMediaReference(uploadDir(), 'taken.wav', path, await sha256File(path));
  writeWav(path, 0.8, 10);
  const { readdir, stat } = fs.promises;
  const entry = { isDirectory: () => false, isFile: () => true };
  const many = Array.from({ length: 200_000 }, (_, index) => ({ ...entry, name: `phantom-${index}` }));
  Object.assign(fs.promises, {
    readdir: async (...args: Parameters<typeof readdir>) => [...await readdir(...args), ...(args[0] === dirname(full) ? many : [])],
    stat: async (...args: Parameters<typeof stat>) => (String(args[0]).includes('phantom-') ? { size: 1 } : stat(...args)),
  });
  syncBuiltinESMExports();
  const { found } = await search();
  Object.assign(fs.promises, { readdir, stat });
  syncBuiltinESMExports();
  assert.deepEqual(found, [{ name: 'taken.wav', sourcePath: path, path: full }]);
}

console.log('relink.verify: ok');
