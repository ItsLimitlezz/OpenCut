import { contextFor, createTestProject, principal, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mimeFor } from '../media-dir.ts';
import { EXPORT_MEDIA } from '../plugins/export-plan.ts';
import { type Artifact, artifactStore, openArtifact, recoverArtifacts, storeArtifact } from './artifacts.ts';
import type { Principal } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { artifactOperations } from './operations/artifacts.ts';

const dispatcher = createDispatcher(artifactOperations);
const call = (name: string, args: object, caller: Principal = principal(['read', 'export'])) => (
  dispatcher.dispatch(name, args, contextFor(caller))
);

const bytes = randomBytes(300_000);
const { id: projectId, revision } = await createTestProject();
const jobId = randomUUID();
const directory = artifactStore.directory(projectId);

function render(folder = TEST_ROOT): string {
  const path = join(folder, `render-${randomUUID()}.mp4`);
  writeFileSync(path, bytes);
  return path;
}
const store = (sourcePath: string, change: Partial<Parameters<typeof storeArtifact>[0]> = {}) => (
  storeArtifact({ projectId, jobId, revision, sourcePath, name: 'My cut.mp4', media: EXPORT_MEDIA.h264, ...change })
);

assert.deepEqual(await call('list_artifacts', { projectId }), { projectId, artifacts: [], nextOffset: null });
await recoverArtifacts();

// Storing takes the file over and describes exactly the bytes that are served later.
const source = render();
const first = await store(source);
{
  assert.equal(existsSync(source), false);
  const { artifact, path } = await openArtifact(projectId, first.id);
  assert.deepEqual(artifact, first);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(mimeFor(path), 'video/mp4');
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual({ ...first, id: '', createdAt: 0 }, {
    id: '', projectId, createdAt: 0, name: 'My cut.mp4', mediaType: 'video/mp4', sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), jobId, revision,
  });
}

// A source on another file system is copied and then removed.
if (existsSync('/dev/shm') && statSync('/dev/shm').dev !== statSync(TEST_ROOT).dev) {
  const elsewhere = mkdtempSync('/dev/shm/occ-headless-');
  try {
    const far = render(elsewhere);
    const { id } = await store(far);
    assert.equal(existsSync(far), false);
    const { path } = await openArtifact(projectId, id);
    assert.deepEqual(readFileSync(path), bytes);
    await call('delete_artifact', { projectId, artifactId: id });
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
} else {
  console.log('skipped: no second file system for the copy check');
}

// Whatever the project is called, the download name is one plain file name of the right type.
for (const [name, codec, expected] of [
  ['../../etc/passwd', 'h264', '_.._etc_passwd.mp4'],
  ['cut.mp4', 'vp8', 'cut.webm'],
  ['Señal 你好 👩‍🚀', 'wav', 'Señal 你好 👩‍🚀.wav'],
  ['a\r\nb\u007fc\u202egpj', 'mp3', 'a__b_c_gpj.mp3'],
  ['...', 'prores', 'export.mov'],
  ['bad \ud800', 'h264', 'bad \ufffd.mp4'],
  [`a${'你'.repeat(100)}`, 'h264', `a${'你'.repeat(66)}.mp4`],
  [`${'n'.repeat(198)}.mp4`, 'h264', `${'n'.repeat(198)}.mp4`],
] as const) {
  const { id, name: stored } = await store(render(), { name, media: EXPORT_MEDIA[codec] });
  assert.equal(stored, expected);
  const { path } = await openArtifact(projectId, id);
  assert.equal(dirname(path), directory);
  assert.equal(mimeFor(path), EXPORT_MEDIA[codec].mime);
  await call('delete_artifact', { projectId, artifactId: id });
}

// A failure before the record exists leaves the source and nothing else.
{
  const before = readdirSync(directory).sort();
  const kept = render();
  const write = artifactStore.write;
  artifactStore.write = async (artifact) => {
    await write(artifact);
    throw new Error('disk trouble');
  };
  await assert.rejects(store(kept), /disk trouble/);
  // A second service that starts at this moment takes the file for a leftover.
  artifactStore.write = async (artifact) => {
    await recoverArtifacts();
    await write(artifact);
  };
  await assert.rejects(store(kept), /ENOENT/);
  artifactStore.write = write;
  assert.deepEqual(readFileSync(kept), bytes);
  await assert.rejects(store(join(TEST_ROOT, 'missing.mp4')), /ENOENT/);
  assert.deepEqual(readdirSync(directory).sort(), before);

  // Stopped just before the record: the source is still there, and the next start clears the rest.
  const reached = Promise.withResolvers<Artifact>();
  artifactStore.write = (artifact) => { reached.resolve(artifact); return new Promise(() => {}); };
  void store(kept);
  const unrecorded = await reached.promise;
  artifactStore.write = write;
  assert.deepEqual(readFileSync(kept), bytes);
  assert.deepEqual(readFileSync(join(directory, `${unrecorded.id}.mp4`)), bytes, 'complete before it is recorded');
  await refused(openArtifact(projectId, unrecorded.id), 'not_found');
  await recoverArtifacts();
  assert.deepEqual(readdirSync(directory).sort(), before);
}

// Recovery keeps a file whose record is damaged, and files that are not ours.
{
  const damaged = await store(render());
  const record = join(directory, `${damaged.id}.json`);
  const logError = console.error;
  console.error = () => {};
  for (const text of ['{', '[]', JSON.stringify({ ...damaged, sizeBytes: 'big' }), JSON.stringify({ ...damaged, id: first.id })]) {
    writeFileSync(record, text);
    await refused(openArtifact(projectId, damaged.id), 'not_found');
  }
  writeFileSync(join(directory, 'notes.txt'), 'mine');
  await recoverArtifacts();
  assert(existsSync(join(directory, `${damaged.id}.mp4`)));
  assert(existsSync(join(directory, 'notes.txt')));
  assert.equal(((await call('list_artifacts', { projectId })).artifacts as Artifact[]).length, 1);
  console.error = logError;
  for (const name of readdirSync(directory)) if (!name.startsWith(first.id)) rmSync(join(directory, name));
}

// Listing: newest first, paged, with the path to download from and no host path.
{
  const second = await store(render(), { name: 'Second.mp4' });
  await artifactStore.write({ ...second, createdAt: first.createdAt + 1000 });
  const all = await call('list_artifacts', { projectId, limit: 1 });
  assert.deepEqual((all.artifacts as Artifact[]).map(({ id }) => id), [second.id]);
  assert.equal(all.nextOffset, 1);
  const rest = await call('list_artifacts', { projectId, offset: 1 });
  assert.deepEqual(rest, {
    projectId,
    artifacts: [{ ...first, downloadPath: `/api/headless/v1/artifacts/${projectId}/${first.id}` }],
    nextOffset: null,
  });
  assert.deepEqual((await call('get_artifact', { projectId, artifactId: first.id })).artifact, (rest.artifacts as unknown[])[0]);
  assert(!JSON.stringify([all, rest]).includes(TEST_ROOT));
}

// An artifact is found only through its own project, and only a key with `export` deletes it.
{
  const { id: other } = await createTestProject('Other');
  await refused(call('get_artifact', { projectId: other, artifactId: first.id }), 'not_found');
  await refused(call('delete_artifact', { projectId: other, artifactId: first.id }), 'not_found');
  await refused(call('delete_artifact', { projectId, artifactId: first.id }, principal(['read'])), 'forbidden');
  await refused(call('get_artifact', { projectId, artifactId: `../${first.id}` }), 'invalid_request');
  await openArtifact(projectId, first.id);

  assert.deepEqual(await call('delete_artifact', { projectId, artifactId: first.id }), { projectId, artifactId: first.id, deleted: true });
  assert.equal(readdirSync(directory).some((name) => name.startsWith(first.id)), false);
  await refused(call('delete_artifact', { projectId, artifactId: first.id }), 'not_found');
}

// When the file is gone, get_artifact says so and the entry can still be deleted.
{
  const [last] = await artifactStore.list(projectId);
  assert(last);
  rmSync((await openArtifact(projectId, last.id)).path);
  await refused(call('get_artifact', { projectId, artifactId: last.id }), 'not_found');
  await call('delete_artifact', { projectId, artifactId: last.id });
  assert.deepEqual(readdirSync(directory), []);
}
console.log('headless artifacts.verify: ok');
