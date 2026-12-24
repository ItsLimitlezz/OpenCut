import { contextFor, createTestProject, fillDisk, MEDIA_ROOT, principal, refused, TEST_ROOT, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { uploadDir, uploadNameOfSource } from '../media-dir.ts';
import { type ErrorCode, type JsonObject, UPLOAD_CHUNK_BYTES } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { uploadOperations } from './operations/uploads.ts';
import { appendUpload, recoverUploads, removeExpiredUploads, uploads, type Upload } from './uploads.ts';

const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
let freeBytes = 100 * GIB;
fs.statfs = (async () => ({ bavail: freeBytes, bsize: 1 })) as unknown as typeof fs.statfs;
syncBuiltinESMExports();

const dispatcher = createDispatcher(uploadOperations);
const context = contextFor(principal(['upload']));
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, context);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const fileOf = (upload: Upload) => join(uploads.directory(upload.projectId), upload.id, upload.fileName);
const library = () => readdirSync(uploadDir(), { recursive: true }).map(String).sort();

async function create(projectId: string, sizeBytes: number, fileName = 'take one.wav'): Promise<Upload> {
  return (await call('create_upload', { projectId, fileName, sizeBytes })).upload as Upload;
}

async function* bodyOf(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  yield* parts;
}

function append(upload: Upload, offset: number, ...parts: Uint8Array[]): Promise<Upload> {
  return appendUpload({ projectId: upload.projectId, uploadId: upload.id, offset, body: bodyOf(...parts) });
}

async function current({ projectId, id: uploadId }: Upload): Promise<Upload> {
  return (await call('get_upload', { projectId, uploadId })).upload as Upload;
}

/** An upload of a real sound file with every byte sent. */
async function sent(projectId: string, seed: number): Promise<{ upload: Upload; bytes: Buffer; sha256: string }> {
  const path = join(MEDIA_ROOT, `source-${seed}.wav`);
  writeWav(path, 0.5, seed);
  const bytes = readFileSync(path);
  const upload = await append(await create(projectId, bytes.length), 0, bytes);
  return { upload, bytes, sha256: sha256(bytes) };
}

const { id: projectId, revision } = await createTestProject();

// Creating says where to send the bytes and never where they are kept.
{
  const reply = await call('create_upload', { projectId, fileName: 'Entrevista ñ 1.MP4', sizeBytes: 5 });
  const upload = reply.upload as Upload;
  assert.equal(reply.chunkBytes, UPLOAD_CHUNK_BYTES);
  assert.equal(reply.uploadPath, `/api/headless/v1/uploads/${projectId}/${upload.id}`);
  assert.equal(upload.status, 'receiving');
  assert.equal(upload.receivedBytes, 0);
  assert.deepEqual(upload.createdBy, { id: context.principal.id, name: context.principal.name });
  assert(!JSON.stringify(reply).includes(TEST_ROOT));
  await call('cancel_upload', { projectId, uploadId: upload.id });

  for (const fileName of ['', '../x.mp4', 'a/b.mp4', 'a\\b.mp4', '.hidden.mp4', 'a\nb.mp4', 'a\0.mp4', 'a\u009b.mp4', '..', `${'ñ'.repeat(99)}.mp4`]) {
    await refused(create(projectId, 5, fileName), 'invalid_request');
  }
  for (const fileName of ['notes.txt', 'mp4', 'run.sh', 'movie.mp4.exe']) {
    await refused(create(projectId, 5, fileName), 'unsupported_media_type');
  }
  await refused(create(projectId, 0), 'invalid_request');
  await create(projectId, 5, `${'ñ'.repeat(98)}.mp4`).then((longest) => call('cancel_upload', { projectId, uploadId: longest.id }));
  assert.deepEqual((await call('list_uploads', { projectId })).uploads, []);
}

// Chunks land only at the current end, and a refused one leaves everything as it was.
{
  const upload = await create(projectId, 10);
  const unchanged = async (code: ErrorCode, offset: number, ...parts: Uint8Array[]) => {
    const before = await current(upload);
    const bytes = readFileSync(fileOf(upload));
    const error = await refused(append(upload, offset, ...parts), code);
    assert.deepEqual(await current(upload), before);
    assert.deepEqual(readFileSync(fileOf(upload)), bytes);
    return error;
  };
  assert.equal((await append(upload, 0, Buffer.from('ab'), Buffer.from('cd'))).receivedBytes, 4);
  assert.deepEqual((await unchanged('conflict', 0, Buffer.from('ab'))).details, { receivedBytes: 4 });
  await unchanged('conflict', 5, Buffer.from('x'));
  await unchanged('invalid_request', 4, Buffer.from('1234567'));
  await unchanged('invalid_request', 4);
  await unchanged('payload_too_large', 4, Buffer.alloc(UPLOAD_CHUNK_BYTES), Buffer.alloc(1));

  // The connection drops in the middle of a chunk.
  await assert.rejects(appendUpload({
    projectId,
    uploadId: upload.id,
    offset: 4,
    body: (async function* () {
      yield Buffer.from('ef');
      throw new Error('aborted');
    })(),
  }), /aborted/);
  assert.equal((await current(upload)).receivedBytes, 4);
  assert.equal(readFileSync(fileOf(upload), 'utf8'), 'abcd');

  // Two clients send the next chunk at once: one is stored, the other is told where to go on.
  const outcomes = await Promise.allSettled([append(upload, 4, Buffer.from('ef')), append(upload, 4, Buffer.from('gh'))]);
  assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ['fulfilled', 'rejected']);
  assert.equal((await current(upload)).receivedBytes, 6);
  assert.equal(readFileSync(fileOf(upload)).length, 6);

  // The service died after writing bytes that the record does not know about.
  appendFileSync(fileOf(upload), 'left over');
  assert.equal((await append(upload, 6, Buffer.from('i'))).receivedBytes, 7);
  assert.match(readFileSync(fileOf(upload), 'utf8'), /^abcd(?:ef|gh)i$/);
  assert(!JSON.stringify(await current(upload)).includes(TEST_ROOT));
  await call('cancel_upload', { projectId, uploadId: upload.id });
}

// The disk refuses the bytes: the record must not claim them, and the same chunk can be sent again.
// When it only fails after the record was replaced, the reply must not name the old offset.
{
  const upload = await create(projectId, 8);
  const appendWhileFull = async (offset: number, isRefused: Parameters<typeof fillDisk>[0]) => {
    const free = await fillDisk(isRefused);
    return refused(append(upload, offset, Buffer.from('abcd')), 'storage_full').finally(free);
  };
  // Only the four bytes of the upload fail to reach the disk; a record would still be written.
  await appendWhileFull(0, (info) => info.isFile() && info.size === 4);
  assert.deepEqual(await current(upload), upload);
  assert.equal((await append(upload, 0, Buffer.from('abcd'))).receivedBytes, 4);
  const late = await appendWhileFull(4, (info) => info.isDirectory());
  assert.equal((await current(upload)).receivedBytes, 8);
  assert.equal(late.details, undefined);
  await call('cancel_upload', { projectId, uploadId: upload.id });
  assert(!existsSync(fileOf(upload)));
  await refused(append(upload, 8, Buffer.from('x')), 'not_found');
}

// Completing needs every byte and the right checksum; a wrong one starts the upload over.
{
  const bytes = Buffer.from('sound');
  const upload = await create(projectId, bytes.length);
  const complete = (digest: string) => call('complete_upload', { projectId, uploadId: upload.id, sha256: digest });
  await append(upload, 0, bytes.subarray(0, 3));
  assert.deepEqual((await refused(complete(sha256(bytes)), 'conflict')).details, { receivedBytes: 3 });
  await append(upload, 3, Buffer.from('xx'));
  await refused(call('import_upload', { projectId, uploadId: upload.id, expectedRevision: revision }), 'conflict');
  await refused(complete(sha256(bytes)), 'checksum_mismatch');
  assert.equal((await current(upload)).receivedBytes, 0);
  assert.equal((await current(upload)).status, 'receiving');
  await append(upload, 0, bytes);
  const { upload: ready } = await complete(sha256(bytes)) as { upload: Upload };
  assert.equal(ready.status, 'ready');
  assert.deepEqual((await complete(sha256(bytes))).upload, ready);
  await refused(complete(sha256(Buffer.from('other'))), 'conflict');
  assert.deepEqual(await current(upload), ready);
  await call('cancel_upload', { projectId, uploadId: upload.id });
}

/** The current revision and the files behind the assets of the project. */
async function project(): Promise<{ revision: string; files: string[] }> {
  const { doc, revision } = (await loadOfflineStoredProject(projectId))!;
  return { revision, files: doc.assets.map((asset) => join(uploadDir(), uploadNameOfSource(asset.src!)!)) };
}

// An imported upload becomes an asset with the client's file name. The library then holds
// the file itself, and the upload no longer takes any space.
{
  const { upload, bytes, sha256: digest } = await sent(projectId, 1);
  const target = { projectId, uploadId: upload.id };
  await call('complete_upload', { ...target, sha256: digest });
  const stale = await refused(call('import_upload', { ...target, expectedRevision: 'v1-00000000' }), 'stale_revision');
  assert.equal(stale.details?.currentRevision, revision);
  assert.equal((await current(upload)).status, 'ready');

  const result = await call('import_upload', { ...target, expectedRevision: revision });
  assert.equal(result.uploadId, upload.id);
  assert.equal(result.changed, true);
  assert.deepEqual((result.imported as Array<{ name: string }>).map((asset) => asset.name), ['take one.wav']);
  assert(!JSON.stringify(result).includes(TEST_ROOT));
  const { revision: now, files: [stored] } = await project();
  assert.equal(now, result.revision);
  assert.deepEqual(readFileSync(stored!), bytes);
  assert(!existsSync(dirname(fileOf(upload))));

  assert.equal((await current(upload)).status, 'imported');
  await refused(call('import_upload', { ...target, expectedRevision: now }), 'conflict');
  await refused(append(upload, bytes.length, Buffer.from('x')), 'invalid_request');
  await call('complete_upload', { ...target, sha256: digest });
  await call('cancel_upload', target);
  assert.deepEqual(readFileSync(stored!), bytes, 'the asset keeps its file');

  // The same content once more adds neither an asset nor a file.
  const before = library();
  const { upload: copy } = await sent(projectId, 1);
  await call('complete_upload', { projectId, uploadId: copy.id, sha256: digest });
  const again = await call('import_upload', { projectId, uploadId: copy.id, expectedRevision: now });
  assert.equal(again.changed, false);
  assert.deepEqual(again.duplicates, [{ path: 'take one.wav', ...(result.imported as object[])[0] }]);
  assert.deepEqual(library(), before);
  assert(!existsSync(dirname(fileOf(copy))));
}

// Where the library is on another file system it gets a copy. When that fails halfway,
// nothing of it stays and the upload can be imported later.
{
  const { upload, bytes, sha256: digest } = await sent(projectId, 2);
  const target = { projectId, uploadId: upload.id };
  await call('complete_upload', { ...target, sha256: digest });
  const { link, copyFile } = fs;
  const { error: log } = console;
  const before = library();
  fs.link = async () => { throw Object.assign(new Error('other file system'), { code: 'EXDEV' }); };
  fs.copyFile = async (_source, file) => {
    writeFileSync(file as string, 'half');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  syncBuiltinESMExports();
  console.error = () => {};
  try {
    const { revision: now } = await project();
    await refused(call('import_upload', { ...target, expectedRevision: now }), 'import_failed');
    assert.deepEqual(library(), before);
    assert.equal((await current(upload)).status, 'ready');
    fs.copyFile = copyFile;
    syncBuiltinESMExports();
    await call('import_upload', { ...target, expectedRevision: now });
  } finally {
    Object.assign(fs, { link, copyFile });
    syncBuiltinESMExports();
    console.error = log;
  }
  assert.deepEqual(readFileSync((await project()).files.at(-1)!), bytes);
  assert(!existsSync(dirname(fileOf(upload))));
}

// A file that is not what its name says is refused without naming a host path.
{
  const before = library();
  const bytes = Buffer.from('not a sound');
  const upload = await append(await create(projectId, bytes.length, 'fake.wav'), 0, bytes);
  const target = { projectId, uploadId: upload.id };
  await call('complete_upload', { ...target, sha256: sha256(bytes) });
  const error = await refused(
    call('import_upload', { ...target, expectedRevision: (await project()).revision }),
    'import_failed',
  );
  assert(!`${error.message}${JSON.stringify(error.details)}`.includes(TEST_ROOT));
  assert(JSON.stringify(error.details).includes('fake.wav'));
  assert.equal((await current(upload)).status, 'ready');
  assert.deepEqual(library(), before);
  await call('cancel_upload', target);
}

// Another project does not see an upload, and lists are paged newest first.
{
  const { id: other } = await createTestProject('Other');
  const uploadId = (await create(other, 5)).id;
  await refused(call('get_upload', { projectId, uploadId }), 'not_found');
  await refused(call('cancel_upload', { projectId, uploadId }), 'not_found');
  const second = await create(other, 6);
  await uploads.write({ ...second, createdAt: second.createdAt + 1 });
  const first = await call('list_uploads', { projectId: other, limit: 1 });
  assert.deepEqual((first.uploads as Upload[]).map((upload) => upload.id), [second.id]);
  const rest = await call('list_uploads', { projectId: other, offset: first.nextOffset });
  assert.deepEqual((rest.uploads as Upload[]).map((upload) => upload.id), [uploadId]);
  assert.equal(rest.nextOffset, null);
  for (const { id } of await uploads.list(other)) await call('cancel_upload', { projectId: other, uploadId: id });
}

// Space is promised once: other unfinished uploads count, also when both are asked for together.
{
  const { id: other } = await createTestProject('Space');
  freeBytes = 10 * GIB;
  await refused(create(projectId, 9 * GIB + 1), 'storage_full');
  const outcomes = await Promise.allSettled([create(projectId, 5 * GIB), create(other, 5 * GIB)]);
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['fulfilled', 'rejected']);
  const [winner] = await uploads.list(projectId).then((all) => all.filter((upload) => upload.status === 'receiving'));
  // Bytes that arrived are already missing from the free space.
  await append(winner!, 0, Buffer.alloc(1024));
  freeBytes -= 1024;
  const filler = await create(other, 4 * GIB);
  await refused(create(other, 1), 'storage_full');
  await call('cancel_upload', { projectId, uploadId: winner!.id });
  await call('cancel_upload', { projectId: other, uploadId: filler.id });
  freeBytes = 100 * GIB;
}

// At most 32 unfinished uploads. Every upload goes a week after its last change.
{
  const { id: busy } = await createTestProject('Busy');
  const all: Upload[] = [];
  for (let index = 0; index < 32; index += 1) all.push(await create(busy, 5));
  await refused(create(busy, 5), 'conflict');
  await create(projectId, 5).then(({ id: uploadId }) => call('cancel_upload', { projectId, uploadId }));

  const longAgo = Date.now() - 8 * DAY;
  await uploads.write({ ...all[0]!, updatedAt: longAgo });
  await uploads.write({ ...all[1]!, updatedAt: Date.now() - 6 * DAY });
  await uploads.write({ ...all[2]!, updatedAt: longAgo, receivedBytes: 5, status: 'ready', sha256: sha256(Buffer.alloc(5)) });
  await uploads.write({ ...all[3]!, updatedAt: longAgo, receivedBytes: 5, status: 'imported', sha256: sha256(Buffer.alloc(5)) });
  await create(busy, 5);
  for (const gone of [all[0]!, all[2]!, all[3]!]) {
    await refused(call('get_upload', { projectId: busy, uploadId: gone.id }), 'not_found');
    assert(!existsSync(dirname(fileOf(gone))));
  }
  for (const kept of [all[1]!, ...all.slice(4)]) assert(existsSync(fileOf(kept)));

  // Starting again: expired uploads and folders nobody owns go, also that of an upload whose
  // import was not cleared up any more. A folder whose record cannot be read stays.
  await uploads.write({ ...all[4]!, updatedAt: longAgo });
  await uploads.write({ ...all[7]!, receivedBytes: 5, status: 'imported', sha256: sha256(Buffer.alloc(5)) });
  const orphan = join(uploads.directory(busy), '11111111-1111-4111-8111-111111111111');
  mkdirSync(orphan);
  writeFileSync(join(orphan, 'half.mp4'), 'x');
  writeFileSync(join(uploads.directory(busy), `${all[5]!.id}.json`), '{ damaged');
  const { error: log } = console;
  console.error = () => {};
  await recoverUploads();
  await removeExpiredUploads();
  console.error = log;
  assert(!existsSync(orphan));
  assert(!existsSync(fileOf(all[4]!)));
  assert(!existsSync(dirname(fileOf(all[7]!))));
  assert.equal((await current(all[7]!)).status, 'imported');
  for (const kept of [all[1]!, all[5]!, all[6]!]) assert(existsSync(fileOf(kept)));
}

console.log('headless uploads.verify: ok');
