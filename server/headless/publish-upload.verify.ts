import { contextFor, createTestProject, MEDIA_ROOT, refused, TEST_ROOT, webPrincipal, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { isDirectoryImportedFile } from '../../shared/directory-import.ts';
import { resolveUploadFile, uploadDir } from '../media-dir.ts';
import { findMedia } from '../web/media-access.ts';
import { putVideo } from '../web/media-test.ts';
import type { ErrorCode, JsonObject } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import type { PublishedFile } from './media-import.ts';
import { recoverImports } from './media-import.ts';
import { editorMediaOperations } from './operations/editor-media.ts';
import { uploadOperations } from './operations/uploads.ts';
import { stopPreviews } from './previews.ts';
import { appendUpload, recoverUploads, uploads, type Upload } from './uploads.ts';

const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.join(' ')); };

const { id: projectId, revision } = await createTestProject();
const { id: otherProject } = await createTestProject('Other');
const dispatcher = createDispatcher([...uploadOperations, ...editorMediaOperations]);
const call = (name: string, args: JsonObject, project = projectId) => (
  dispatcher.dispatch(name, { projectId: project, ...args }, contextFor(webPrincipal(['read', 'upload'], project))));
const publish = (uploadId: string) => call('publish_upload', { uploadId }) as unknown as Promise<PublishedFile>;
const nameOf = ({ src }: PublishedFile) => src.slice('/media/uploads/'.length);
const library = () => (existsSync(uploadDir()) ? readdirSync(uploadDir(), { recursive: true }).map(String).filter((name) => !name.startsWith('.preview')).sort() : []);

async function send(fileName: string, bytes: Buffer): Promise<{ id: string; sha256: string }> {
  const { id } = (await call('create_upload', { fileName, sizeBytes: bytes.length })).upload as Upload;
  await appendUpload({ projectId, uploadId: id, offset: 0, body: (async function* () { yield bytes; }()) });
  return { id, sha256: createHash('sha256').update(bytes).digest('hex') };
}
async function complete(fileName: string, bytes: Buffer): Promise<string> {
  const { id, sha256 } = await send(fileName, bytes);
  await call('complete_upload', { uploadId: id, sha256 });
  return id;
}

const wavPath = join(MEDIA_ROOT, 'voice.wav');
writeWav(wavPath);
const wav = readFileSync(wavPath);
mkdirSync(uploadDir(), { recursive: true });

// The library gets the file, the project stays as it was, and only its members can read the file.
let first: PublishedFile;
{
  const uploadId = await complete('Entrevista ñ.wav', wav);
  first = await publish(uploadId);
  assert.equal(first.name, 'Entrevista ñ.wav');
  assert.equal(first.contentHash, createHash('sha256').update(wav).digest('hex'));
  assert.equal(first.metadata.kind, 'audio');
  assert(isDirectoryImportedFile({ importId: 'one', src: first.src, name: first.name, contentHash: first.contentHash, ...first.metadata }));
  assert(!JSON.stringify(first).includes(TEST_ROOT));
  assert.deepEqual(readFileSync(resolveUploadFile(nameOf(first))!), wav);
  assert.equal((await loadOfflineStoredProject(projectId))!.revision, revision);
  assert.deepEqual(await findMedia([nameOf(first)], [otherProject]), new Map());
  assert.deepEqual(await findMedia([nameOf(first)], [projectId]), new Map([[nameOf(first), projectId]]));

  // A reply that got lost: the same answer and no second file. Two at the same time share one too.
  const files = library();
  assert.deepEqual(await publish(uploadId), first);
  assert.deepEqual(library(), files);
  assert.equal(existsSync(join(uploads.directory(projectId), uploadId)), false);
  await refused(call('import_upload', { uploadId, expectedRevision: revision }), 'conflict');
}

// The same content sent again gets a new name, so relinking never changes what an address leads to.
{
  const uploadId = await complete('Entrevista ñ.wav', wav);
  const [second, same] = await Promise.all([publish(uploadId), publish(uploadId)]);
  assert.deepEqual(second, same);
  assert.notEqual(second.src, first.src);
  assert.equal(second.contentHash, first.contentHash);
  assert.deepEqual(readFileSync(resolveUploadFile(nameOf(first))!), wav);
}

// A video comes out in a form that browsers play, with its size and length.
{
  const source = putVideo('source.mov', { seconds: 1.5 });
  const { src, metadata } = await publish(await complete('clip.mov', readFileSync(source)));
  assert.match(src, /\.mp4$|\.mov$/);
  assert.deepEqual([metadata.kind, metadata.width, metadata.height], ['video', 320, 180]);
  assert(Math.abs((metadata.durationSeconds as number) - 1.5) < 0.1);
  for (const name of [src.slice('/media/uploads/'.length), metadata.storedName as string]) {
    assert.deepEqual(await findMedia([name], [projectId]), new Map([[name, projectId]]));
  }
}

// Browsers cannot play this one. The library gets a converted copy, and keeps the original for the export.
{
  const source = readFileSync(putVideo('source.mp4', { options: ['-c:v', 'mpeg4'] }));
  const before = library();
  const { src } = await publish(await complete('old camera.mp4', source));
  assert.match(src, /\.normalized\.mp4$/);
  assert.ok(resolveUploadFile(nameOf({ src } as PublishedFile)), 'the converted file is there');
  const uuid = nameOf({ src } as PublishedFile).slice(0, 36);
  assert.deepEqual(library().filter((name) => !before.includes(name) && !name.startsWith('.')), [`${uuid}.mp4`, `${uuid}.normalized.mp4`]);
}

// A start of the service removes what an import left halfway, not what was published and is in no document yet.
{
  const files = library();
  await Promise.all([recoverImports(), recoverUploads()]);
  assert.deepEqual(library(), files);
}

// What is not ready, not media, or not of this project is refused, and leaves nothing.
{
  const files = library();
  const refuse = (uploadId: string, code: ErrorCode, project = projectId) => refused(call('publish_upload', { uploadId }, project), code);
  const { id } = await send('voice.wav', wav);
  await refuse(id, 'conflict');
  await refuse(id, 'not_found', otherProject);
  const list = await complete('list.mp4', Buffer.from('ffconcat version 1.0\nfile source.mov\n'));
  await refuse(list, 'import_failed');
  assert(logged.some((line) => line.includes('could not publish')));
  assert.equal(((await call('get_upload', { uploadId: list })).upload as Upload).status, 'ready');
  await refused(dispatcher.dispatch('publish_upload', { projectId, uploadId: list }, contextFor(webPrincipal(['read'], projectId))), 'forbidden');
  assert.deepEqual(library(), files);
}

await stopPreviews();
console.log('publish-upload.verify: ok');
