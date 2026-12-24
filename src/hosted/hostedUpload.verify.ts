// Uploads over a bad network, after a reload and beside other windows, against the server's own upload code.
import { goTo, lost, openTestProject, sent, serve, until, setNetwork } from './hostedTest';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError, defineOperation, type JsonObject } from '../../server/headless/contract';
import { uploadOperations } from '../../server/headless/operations/uploads';
import { uploads, type Upload } from '../../server/headless/uploads';
import {
  activeUploads, discardUpload, HostedUploadError, interruptedUploads, subscribeUploads, uploadHostedFile,
} from './hostedUpload';

const MIB = 1024 * 1024;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const projectId = await openTestProject();

/** What the library got, by its address there. */
const library = new Map<string, Buffer>();
const call = serve([...uploadOperations, defineOperation<{ projectId: string; uploadId: string }>({
  name: 'publish_upload',
  description: 'Stores the file without the media tools, which this is not about.',
  scope: 'upload', access: 'project', mutates: true,
  inputSchema: {
    type: 'object', properties: { projectId: { type: 'string' }, uploadId: { type: 'string' } },
    required: ['projectId', 'uploadId'], additionalProperties: false,
  },
  async run({ uploadId }) {
    const upload = await uploads.read(projectId, uploadId);
    if (upload?.status !== 'ready') throw new ApiError('conflict', 'This upload is not complete yet.');
    const src = `/media/uploads/${uploadId}-${upload.fileName}`;
    library.set(src, readFileSync(join(uploads.directory(projectId), uploadId, upload.fileName)));
    return { src, name: upload.fileName, contentHash: upload.sha256!, metadata: { kind: 'video', width: 320, height: 180, storedName: 'x' } };
  },
})]);
const stored = async () => (await call('list_uploads', { projectId })).uploads as Upload[];
const cleanUp = async () => { for (const { id } of await stored()) await call('cancel_upload', { projectId, uploadId: id }); };
const send = (file: File, onProgress?: (ratio: number) => void) => uploadHostedFile(file, onProgress, { retryAfterMs: 5 });
const count = (name: string) => sent.filter((request) => request.name === name).length;
const bytes = randomBytes(6 * MIB);
const clip = (content: Uint8Array = bytes) => new File([new Uint8Array(content)], 'clip.mp4');
const pausedAt = async (offset: number, file = clip()) => {
  setNetwork((request, answer) => (request.name === 'chunk' && request.offset >= offset ? new Promise(() => {}) : answer()));
  const sending = send(file).catch((error: unknown) => error);
  await until(() => sent.some((request) => request.name === 'chunk' && request.offset >= offset));
  goTo('#/');
  assert(await sending instanceof HostedUploadError);
  goTo(`#/editor/${projectId}`);
};

// A good network: the file arrives whole, with progress, and the editor hears what it needs.
{
  setNetwork();
  const ratios: number[] = [];
  const { src, sourceContentHash, ready } = await send(clip(), (ratio) => ratios.push(ratio));
  assert.deepEqual(library.get(src), bytes);
  assert.equal(sourceContentHash, sha256(bytes));
  assert.deepEqual(ready, { width: 320, height: 180 });
  assert.deepEqual(ratios, [...ratios].sort((a, b) => a - b));
  assert.equal(ratios[0], 0);
  assert.equal(ratios.at(-1), 1);
  assert(ratios.length > 3);
  assert.deepEqual(activeUploads(), []);
  await cleanUp();
}

// Every kind of request fails, some before and some after the server did it. It is still one upload.
{
  const seen = new Map<string, number>();
  setNetwork(async ({ name }, answer) => {
    const time = (seen.get(name) ?? 0) + 1;
    seen.set(name, time);
    if (time === 1) lost();
    const response = await answer();
    if (time === 2) lost();
    if (time === 3) return new Response('<h1>502 Bad Gateway</h1>', { status: 502 });
    return response;
  });
  const states = new Set<string>();
  const unsubscribe = subscribeUploads(() => activeUploads().forEach(({ waiting, finishing }) => states.add(`${waiting}${finishing}`)));
  const { src } = await send(clip());
  unsubscribe();
  assert.deepEqual(library.get(src), bytes);
  assert.equal((await stored()).length, 1);
  assert(states.has('truefalse'), 'says that it waits');
  assert(states.has('falsetrue'), 'says that the server is busy with it');
  assert.equal(count('create_upload'), 2, 'the one with the lost answer is found again');
  for (const name of ['list_uploads', 'chunk', 'get_upload', 'complete_upload', 'publish_upload']) {
    assert(count(name) > 3, `${name} was tried again`);
  }
  await cleanUp();
}

// After a reload the same file goes on where it stopped, and until then the page offers that.
{
  await pausedAt(3 * MIB);
  const [left] = await interruptedUploads(projectId);
  assert.equal(left!.receivedBytes, 3 * MIB);
  setNetwork();
  let offered: Promise<readonly unknown[]> | undefined;
  const { src } = await send(clip(), (ratio) => {
    if (ratio > 0.6) offered ??= interruptedUploads(projectId);
  });
  assert.deepEqual(library.get(src), bytes);
  assert.equal(count('create_upload'), 0);
  assert.equal(sent.find(({ name }) => name === 'chunk')!.offset, 3 * MIB);
  assert.deepEqual(await offered, [], 'what a window sends is not offered');
  await cleanUp();
}

// Another file with the same name and size: the server notices, and the right one arrives.
{
  await pausedAt(3 * MIB, clip(randomBytes(bytes.length)));
  setNetwork();
  const { src } = await send(clip());
  assert.deepEqual(library.get(src), bytes);
  assert.equal(count('complete_upload'), 2);
  await cleanUp();
}

// Two windows with the same file at the same time do not disturb each other.
{
  setNetwork();
  const first = send(clip());
  await until(() => sent.some(({ offset }) => offset > 0)); // The second window finds it on the server.
  const [one, other] = await Promise.all([first, send(clip())]);
  assert.notEqual(one!.src, other!.src);
  assert.deepEqual([library.get(one!.src), library.get(other!.src)], [bytes, bytes]);
  assert.equal(count('chunk'), new Set(sent.filter(({ name }) => name === 'chunk').map(({ offset }) => offset)).size * 2, 'nothing is sent twice');
  await cleanUp();
}

// Somebody else's upload is neither offered nor continued.
{
  const other = { id: 'user:other', name: 'Other', scopes: ['upload' as const] };
  const { upload } = await call('create_upload', { projectId, fileName: 'clip.mp4', sizeBytes: bytes.length } satisfies JsonObject, other);
  assert.deepEqual(await interruptedUploads(projectId), []);
  await send(clip());
  assert.equal(((await call('get_upload', { projectId, uploadId: (upload as Upload).id })).upload as Upload).receivedBytes, 0);
  await cleanUp();
}

// A proxy that takes less at once gets less.
{
  setNetwork(({ size }, answer) => (size > MIB / 2 ? Promise.resolve(new Response('<h1>413</h1>', { status: 413 })) : answer()));
  const { src } = await send(clip());
  assert.deepEqual(library.get(src), bytes);
  assert.equal(sent.filter(({ size }) => size > MIB / 2).length, 1, 'it asks for more only once');
  await cleanUp();
}

// Cancelled: gone from the server, also when the network is slow.
{
  setNetwork((request, answer) => (request.name === 'chunk' && request.offset ? new Promise(() => {}) : answer()));
  const sending = send(clip()).catch((error: unknown) => error);
  await until(() => sent.some(({ offset }) => offset > 0));
  activeUploads()[0]!.cancel();
  assert(await sending instanceof HostedUploadError);
  assert.deepEqual([await stored(), activeUploads()], [[], []]);
}

// What waiting does not help is said at once, and a logout keeps what has arrived.
{
  setNetwork(({ name, offset }, answer) => (name === 'chunk' && offset
    ? Promise.resolve(Response.json({ ok: false, error: { code: 'unauthenticated', message: 'Log in.' } }, { status: 401 })) : answer()));
  await assert.rejects(send(clip()), HostedUploadError);
  assert.equal(count('chunk'), 2);
  setNetwork();
  const [left] = await interruptedUploads(projectId);
  assert.equal(left!.receivedBytes, MIB);
  await discardUpload(projectId, left!.id);
  await assert.rejects(send(new File(['x'], 'notes.exe')), HostedUploadError);
  assert.equal(count('create_upload'), 1);
  assert.deepEqual(await stored(), []);
}

// A file that the server cannot read is not offered to be sent again.
{
  setNetwork(({ name }, answer) => (name === 'publish_upload'
    ? Promise.resolve(Response.json({ ok: false, error: { code: 'import_failed', message: 'ffprobe exited with 1' } }, { status: 422 })) : answer()));
  await assert.rejects(send(clip()), (error) => error instanceof HostedUploadError && !/ffprobe|100%/.test(error.message));
  assert.deepEqual([await stored(), await interruptedUploads(projectId)], [[], []]);
}

console.log('hostedUpload.verify: ok');
