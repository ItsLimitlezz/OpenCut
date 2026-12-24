import { contextFor, createTestProject, MEDIA_ROOT, principal, refused, TEST_ROOT, writeWav } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, watch, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { seedKeystore } from '../keystore.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { resolveUploadFile, uploadDir, uploadNameOfSource } from '../media-dir.ts';
import { ApiError, type JsonObject } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { importFiles, type ImportResult, recoverImports, stopImports } from './media-import.ts';
import { mediaOperations } from './operations/media.ts';
import { recordStore, type StoredRecord } from './records.ts';
import { replaceDocument } from './transaction.ts';

// occ serve fixes the approved roots the same way.
seedKeystore({ AGENT_IMPORT_ROOTS: MEDIA_ROOT });
const dispatcher = createDispatcher(mediaOperations);
const caller = principal(['import']);
const logged: string[] = [];
console.error = (...line: unknown[]) => { logged.push(line.join(' ')); };

interface Listing extends JsonObject {
  readonly path: string | null;
  readonly entries: ReadonlyArray<{ readonly path: string; readonly name: string; readonly kind: string; readonly sizeBytes?: number; readonly modifiedAt?: number }>;
  readonly nextOffset: number | null;
  readonly incomplete: boolean;
}
const list = (args: JsonObject = {}) => dispatcher.dispatch('list_media', args, contextFor(caller)) as Promise<Listing>;
const importAssets = (projectId: string, expectedRevision: string, paths: readonly string[]) => (
  dispatcher.dispatch('import_assets', { projectId, expectedRevision, paths }, contextFor(caller)) as Promise<ImportResult>
);
const names = ({ entries }: Listing) => entries.map((entry) => entry.name);
const stored = async (id: string) => (await loadOfflineStoredProject(id))!;
const filesIn = (directory: string) => readdirSync(directory, { recursive: true }).map(String).sort();

const pending = recordStore<StoredRecord & { storedNames: readonly string[] }>('imports', (value) => value as never);

const media = (...parts: string[]) => join(MEDIA_ROOT, ...parts);
const outside = join(TEST_ROOT, 'outside');
mkdirSync(join(outside, 'folder'), { recursive: true });
mkdirSync(media('Interview', 'day 2'), { recursive: true });
writeWav(join(outside, 'secret.wav'));
writeWav(media('a.wav'), 0.5, 1);
writeWav(media('b.wav'), 0.5, 2);
writeWav(media('Interview', 'day 2', 'Señor Müller.wav'), 0.5, 3);
writeFileSync(media('notes.txt'), 'not media');
writeFileSync(media('broken.mp4'), 'this is not a video');
symlinkSync(outside, media('way-out'));
symlinkSync(join(outside, 'folder'), media('way-out-folder'));
symlinkSync(join(outside, 'gone'), media('dangling'));
symlinkSync(media('Interview'), media('alias'));

// Browsing: roots first, then folders with paging, search and kinds.
{
  assert.deepEqual(await list(), {
    path: null, entries: [{ path: MEDIA_ROOT, name: 'media-root', kind: 'directory' }], nextOffset: null, incomplete: false,
  });
  await refused(list({ query: 'wav' }), 'invalid_request');

  const first = await list({ path: MEDIA_ROOT, limit: 2 });
  assert.deepEqual(names(first), ['Interview', 'a.wav']);
  assert.equal(first.path, MEDIA_ROOT);
  assert.equal(first.incomplete, false);
  assert.equal(first.entries[1]!.sizeBytes, readFileSync(media('a.wav')).length);
  assert(Number.isInteger(first.entries[1]!.modifiedAt));
  assert.deepEqual(names(await list({ path: `${MEDIA_ROOT}/`, limit: 2, offset: first.nextOffset! })), ['b.wav', 'broken.mp4']);
  assert.deepEqual(names(await list({ path: MEDIA_ROOT, recursive: true, query: 'SEÑOR', kind: 'audio' })), ['Señor Müller.wav']);
  assert.deepEqual(names(await list({ path: MEDIA_ROOT, kind: 'video' })), ['broken.mp4']);

  // Entries keep the path the client used, which import_assets accepts again.
  const throughAlias = await list({ path: media('alias'), recursive: true, kind: 'audio' });
  assert.deepEqual(throughAlias.entries.map((entry) => entry.path), [media('alias', 'day 2', 'Señor Müller.wav')]);
}

// Nothing outside the roots is reachable, and the answer never says whether it exists.
{
  const { id, revision } = await createTestProject();
  const answers = [];
  for (const path of [
    outside, join(outside, 'gone'), '/', `${MEDIA_ROOT}-other`,
    `${MEDIA_ROOT}/../outside`, `${MEDIA_ROOT}/../gone`,
    media('way-out'), media('way-out', 'folder'), media('way-out', 'gone'), media('way-out', 'secret.wav', 'x'),
    media('dangling'), media('dangling', 'x'),
  ]) {
    answers.push((await refused(list({ path }), 'forbidden')).message);
    const { details } = await refused(importAssets(id, revision, [path]), 'import_failed');
    answers.push((details as unknown as ImportResult).errors[0]!.error);
  }
  assert.equal(new Set(answers).size, 1, 'one answer for everything outside');
  // ".." is taken from the path as written: from inside the link it would leave the root.
  await refused(list({ path: `${MEDIA_ROOT}/way-out-folder/../gone` }), 'not_found');
  await refused(list({ path: `${MEDIA_ROOT}/way-out-folder/../secret.wav` }), 'not_found');
  const missing = await refused(list({ path: media('missing') }), 'not_found');
  assert(!missing.message.includes('ENOENT'));
  await refused(list({ path: media('a.wav') }), 'invalid_request');
  await refused(list({ path: 'media-root' }), 'invalid_request');
  await refused(list({ path: `${MEDIA_ROOT}/a\0b` }), 'invalid_request');
  const started = process.cpuUsage();
  await refused(list({ path: MEDIA_ROOT + '/x'.repeat(20_000) }), 'not_found');
  assert(process.cpuUsage(started).user < 3_000_000, 'a very long path is answered at once');
}

// An import references the file where it is and reports what it could not use.
{
  const { id, revision } = await createTestProject();
  const before = filesIn(MEDIA_ROOT);
  const result = await importAssets(id, revision, [
    media('a.wav'), media('alias'), media('notes.txt'), media('broken.mp4'), media('missing.wav'), join(outside, 'secret.wav'),
  ]);
  const { doc, revision: current } = await stored(id);
  assert.equal(result.projectId, id);
  assert.equal(result.previousRevision, revision);
  assert.equal(result.revision, current);
  assert.equal(result.changed, true);
  assert.deepEqual(result.imported.map(({ name, kind }) => [name, kind]), [['a.wav', 'audio'], ['Señor Müller.wav', 'audio']]);
  assert.deepEqual(result.imported.map((entry) => entry.id).sort(), doc.assets.map((asset) => asset.id).sort());
  assert.equal(resolveUploadFile(uploadNameOfSource(doc.assets.find((asset) => asset.name === 'a.wav')!.src!)!), media('a.wav'));
  assert.deepEqual(result.unsupportedFiles, [media('notes.txt')]);
  assert.deepEqual(result.errors.map((entry) => entry.path).sort(), [media('broken.mp4'), media('missing.wav'), join(outside, 'secret.wav')].sort());
  for (const { error } of result.errors) assert.match(error, /^[\x20-\x7e]+$/, 'errors are plain English');
  assert(logged.some((line) => line.includes('broken.mp4')), 'the reason is in the log');
  assert.deepEqual(filesIn(MEDIA_ROOT), before);

  // The same content again is a success that changes nothing.
  const again = await importAssets(id, current, [media('a.wav'), media('missing.wav')]);
  assert.equal(again.changed, false);
  assert.equal(again.revision, current);
  assert.deepEqual(again.duplicates, [{ path: media('a.wav'), ...result.imported[0] }]);
  assert.equal(again.errors.length, 1);
  assert.deepEqual(await stored(id), { projectId: id, doc, revision: current });

  const nothing = await refused(
    importAssets(id, current, [media('notes.txt'), media('broken.mp4')]),
    'import_failed',
    /^Nothing could be imported\. \S+\/broken\.mp4: The service could not import this file\. .* The details name 1 more\.$/,
  );
  await refused(importAssets(id, current, [media('notes.txt')]), 'import_failed', /notes\.txt: Files of this type cannot be imported\.$/);
  const { errors, unsupportedFiles } = nothing.details as unknown as ImportResult;
  assert.deepEqual(unsupportedFiles, [media('notes.txt')]);
  assert.deepEqual(errors.map((entry) => entry.path), [media('broken.mp4')]);
}

// A stale revision is refused before any work; one that turns stale during the work
// writes nothing and leaves no files, including converted copies.
{
  execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10:duration=0.3', '-c:v', 'mpeg4', media('old-codec.mp4')]);
  await sharp({ create: { width: 4200, height: 40, channels: 3, background: '#468' } }).jpeg().toFile(media('wide.jpg'));
  writeFileSync(media('wide.preview.jpg'), 'someone else\'s file');
  const before = filesIn(MEDIA_ROOT);
  const paths = [media('a.wav'), media('old-codec.mp4'), media('wide.jpg')];
  const { id, revision } = await createTestProject();
  const uploads = filesIn(uploadDir());
  await refused(importAssets(id, 'v1-00000000', [media('missing.wav')]), 'stale_revision');

  const outcomes = await Promise.allSettled([importAssets(id, revision, paths), importAssets(id, revision, paths)]);
  const lost = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(lost.length, 1);
  assert.equal((lost[0]!.reason as ApiError).code, 'stale_revision');
  const { doc } = await stored(id);
  assert.equal(doc.assets.length, 3);
  const files = doc.assets.map((asset) => resolveUploadFile(uploadNameOfSource(asset.src!)!));
  assert(files.every((file) => file && existsSync(file)), 'every imported file can be opened');
  const created = filesIn(uploadDir()).filter((file) => !uploads.includes(file));
  assert.equal(created.length, 6, `one import: three references, a preview, a converted video and its record, not ${created.join(', ')}`);
  assert.deepEqual(filesIn(MEDIA_ROOT), before);
  assert.equal(readFileSync(media('wide.preview.jpg'), 'utf8'), 'someone else\'s file');

  // A file that changes after its conversion is refused, and the conversion goes too.
  const other = await createTestProject();
  const settled = filesIn(uploadDir());
  for (const [file, converted] of [['old-codec.mp4', '.normalized.mp4'], ['wide.jpg', '.preview.jpg']] as const) {
    let touches = 0;
    const watcher = watch(uploadDir(), (_event, name) => {
      if (!name?.endsWith(converted)) return;
      touches += 1;
      utimesSync(media(file), touches, touches);
    });
    await refused(importAssets(other.id, other.revision, [media(file)]), 'import_failed');
    watcher.close();
    assert(touches > 0, `${file} was converted`);
    assert.deepEqual(filesIn(uploadDir()), settled);
  }
}

// A service that stops ends a running conversion. The import is refused and leaves nothing, not even half a file.
{
  execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=10', '-c:v', 'mpeg4', media('long.mp4')]);
  const { id, revision } = await createTestProject();
  const before = filesIn(uploadDir());
  const refusal = refused(importAssets(id, revision, [media('long.mp4')]), 'unavailable');
  while (!filesIn(uploadDir()).some((name) => name.includes('.norm-'))) await delay(5);
  assert.equal((await pending.list(id))[0]!.storedNames.length, 1, 'a service that is killed now leaves word of its files');
  await stopImports();
  await refusal;
  assert.deepEqual(filesIn(uploadDir()), before);
  assert.equal((await stored(id)).revision, revision);
  // Neither does one that fails for a reason nobody foresaw.
  await assert.rejects(importFiles({ projectId: id, expectedRevision: revision, paths: [media('wide.jpg')], principal: null as never }), TypeError);
  assert.deepEqual(filesIn(uploadDir()), before);
  assert.deepEqual(await pending.list(id), []);
}

// A killed service leaves the files of its import. The next one removes those that neither the
// project nor one of its versions uses: the import may have reached the project just before.
{
  const { id, revision } = await createTestProject();
  const { revision: withSound } = await importAssets(id, revision, [media('a.wav')]);
  const { doc } = await stored(id);
  const { revision: withPhoto } = await importAssets(id, withSound, [media('wide.jpg')]);
  assert.deepEqual(await pending.list(id), []);
  const used = (await stored(id)).doc.assets.map((asset) => uploadNameOfSource(asset.src!)!);
  await replaceDocument({ projectId: id, expectedRevision: withPhoto, doc });
  assert.equal((await stored(id)).doc.assets.length, 1, 'only a version uses the photo');
  const before = filesIn(uploadDir());
  const unused = randomUUID();
  const other = randomUUID();
  const left = [`${unused}.mov`, `.${unused}.normalized.mp4.norm-1a-2b.tmp.mp4`, `.references/${unused}.mov.json`, `.references/.${unused}.mov.x.tmp`];
  for (const name of [...left, `${other}.mov`]) writeFileSync(join(uploadDir(), name), 'half');
  await pending.write({ id: randomUUID(), projectId: id, createdAt: 1, storedNames: [...used.map((name) => name.replace('.preview', '')), `${unused}.mov`] });
  await recoverImports();
  assert.deepEqual(filesIn(uploadDir()), [...before, `${other}.mov`].sort(), 'only files of the interrupted import go');
  assert.deepEqual(await pending.list(id), []);
}

// So does what a failed try left before the next one worked.
{
  const { id, revision } = await createTestProject();
  const before = filesIn(uploadDir());
  const { writeFile } = fs;
  let tries = 0;
  fs.writeFile = async (file, ...rest) => {
    if (!String(file).includes('.references') || (tries += 1) > 1) return writeFile(file, ...rest);
    writeFileSync(String(file), 'half');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  syncBuiltinESMExports();
  const { imported, errors } = await importAssets(id, revision, [media('b.wav')]).finally(() => {
    fs.writeFile = writeFile;
    syncBuiltinESMExports();
  });
  assert.deepEqual([tries, imported.length, errors.length], [2, 1, 0]);
  const { src } = (await stored(id)).doc.assets[0]!;
  assert.deepEqual(filesIn(uploadDir()), [...before, `.references/${uploadNameOfSource(src!)}.json`].sort());
  assert.deepEqual(await pending.list(id), []);
}

// Every kind of file that list_media offers can be imported.
{
  const folder = media('formats');
  mkdirSync(folder);
  const video = ['mov', 'webm', 'gif'].flatMap((type) => ['-map', '0:v', join(folder, `v.${type}`)]);
  const audio = ['mp3', 'm4a', 'aac', 'ogg', 'opus', 'flac'].flatMap((type) => ['-map', '1:a', join(folder, `a.${type}`)]);
  execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x48:rate=10:duration=0.3', '-f', 'lavfi', '-i', 'sine=duration=0.3', ...video, ...audio]);
  for (const type of ['png', 'webp', 'avif'] as const) {
    await sharp({ create: { width: 64, height: 48, channels: 3, background: '#468' } }).toFormat(type).toFile(join(folder, `i.${type}`));
  }
  writeFileSync(join(folder, 's.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
  // A recorder may give its own format a familiar name.
  execFileSync(ffmpegBin(), ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.3', '-f', 'wv', join(folder, 'recorder.wav')]);
  const { id, revision } = await createTestProject();
  const folders = ['a', 'b'].map((name) => join(folder, name));
  for (const [index, name] of folders.entries()) {
    mkdirSync(name);
    writeWav(join(name, 'same name.wav'), 0.2, 20);
    writeFileSync(join(name, 'notes.txt'), String(index));
  }
  const { imported, duplicates, unsupportedFiles, errors } = await importAssets(id, revision, [folder]);
  assert.deepEqual(errors, []);
  assert.equal(imported.length, 15);
  const { doc } = await stored(id);
  assert.deepEqual(doc.assets.map(({ id: asset, name, kind }) => ({ id: asset, name, kind })), imported, 'the project keeps every kind');
  // Of two files with one content, the second names the asset that the first became.
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0]!.path, join(folders[1]!, 'same name.wav'));
  assert.equal(duplicates[0]!.id, imported.find(({ name }) => name === 'same name.wav')!.id);
  assert.deepEqual([...unsupportedFiles].sort(), folders.map((name) => join(name, 'notes.txt')));
}

// An upload imports from its own folder only, which is never named. The library keeps the
// file itself, so that the folder can go.
{
  const { id, revision } = await createTestProject();
  const root = join(TEST_ROOT, 'uploads of clients');
  mkdirSync(root);
  writeWav(join(root, 'from client.wav'), 0.5, 9);
  writeFileSync(join(root, 'bad file.mp4'), 'no video');
  const upload = (...paths: string[]) => importFiles({ projectId: id, expectedRevision: revision, paths, principal: caller, uploadFolder: root });
  const failed = await refused(upload(join(root, 'bad file.mp4'), media('a.wav')), 'import_failed');
  assert.deepEqual((failed.details as unknown as ImportResult).errors.map((entry) => entry.path).sort(), ['a.wav', 'bad file.mp4']);
  assert(!JSON.stringify(failed.details).includes(TEST_ROOT));
  const result = await upload(join(root, 'from client.wav'));
  assert.equal(result.imported[0]!.name, 'from client.wav');
  const { doc, revision: current } = await stored(id);
  assert.equal(current, result.revision);
  const kept = resolveUploadFile(uploadNameOfSource(doc.assets[0]!.src!)!)!;
  assert.equal(dirname(kept), uploadDir());
  assert.deepEqual(readFileSync(kept), readFileSync(join(root, 'from client.wav')));

  // The import fails for a reason nobody foresaw, but only after the project has the file: the file stays.
  const { exec } = DatabaseSync.prototype;
  writeWav(join(root, 'just in time.wav'), 0.5, 10);
  DatabaseSync.prototype.exec = function (sql) {
    exec.call(this, sql);
    if (sql !== 'COMMIT') return;
    const project = this.prepare('SELECT v FROM kv WHERE k = ?').get(`project:${id}`);
    if (String(project!.v).includes('just in time.wav')) throw new Error('lost contact');
  };
  await assert.rejects(
    importFiles({ projectId: id, expectedRevision: current, paths: [join(root, 'just in time.wav')], principal: caller, uploadFolder: root }),
    /lost contact/,
  ).finally(() => { DatabaseSync.prototype.exec = exec; });
  const { doc: after, revision: now } = await stored(id);
  assert.equal(after.assets.length, 2);
  for (const { src } of after.assets) assert(existsSync(join(uploadDir(), uploadNameOfSource(src!)!)));

  // A playlist named like a video or a photo must not bring in a file from elsewhere,
  // nor tell whether that file exists.
  const next = (name: string) => importFiles({ projectId: id, expectedRevision: now, paths: [join(root, name)], principal: caller, uploadFolder: root });
  for (const [name, target] of [['list.mp4', 'old-codec.mp4'], ['list.jpg', 'old-codec.mp4'], ['gone.jpg', 'gone.mp4']] as const) {
    writeFileSync(join(root, name), `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1S"
      profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period><AdaptationSet mimeType="video/mp4">
      <Representation id="1" bandwidth="1000"><BaseURL>${media(target)}</BaseURL></Representation></AdaptationSet></Period></MPD>`);
    await refused(next(name), 'import_failed');
  }
  assert(logged.at(-1)!.includes('not on whitelist'));

  // An SVG named like a photo gets no preview: drawing it could put other images from the upload directory in it.
  writeFileSync(join(root, 'photo.jpg'), gzipSync('<svg xmlns="http://www.w3.org/2000/svg" width="5000" height="10"/>'));
  await next('photo.jpg');
  assert.doesNotMatch((await stored(id)).doc.assets.find((asset) => asset.name === 'photo.jpg')!.src!, /preview/);
}

console.log('headless media.verify: ok');
