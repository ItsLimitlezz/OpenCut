// The page asks the server for one file after the other. What it does with the answers: folders, files that are
// there already, a lost connection, a NAS that goes away, and somebody who has seen enough.
import { goTo, lost, until } from './hostedTest';
import assert from 'node:assert/strict';
import { SERVER_IMPORT_PATH, SERVER_MEDIA_SCAN_PATH, type ServerImportLine, type ServerMediaFile } from '../../shared/hosted-editor';
import type { MediaAsset } from '../editor/types';
import { activeUploads } from './hostedUpload';
import { importFromServer, type ImportTarget } from './serverImport';

goTo('#/editor/p1');

const hashOf = (path: string) => Buffer.from(path).toString('hex').padEnd(64, '0').slice(0, 64);
const file = (path: string, folders: string[] = [], size = 10): ServerMediaFile => ({ path, folders, size, name: path.split('/').pop()!, modifiedAt: 5 });
const published = (path: string): ServerImportLine => ({
  published: { src: `/media/uploads/${path.replace('/', '-')}`, name: path.split('/').pop(), contentHash: hashOf(path), metadata: { kind: 'image', size: 10, sourceModifiedAt: 5 } },
} as unknown as ServerImportLine);
const answer = (...lines: ServerImportLine[]) => new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
const failure = (reason: string, code = 'invalid_input') => answer({ progress: null }, { code, error: 'no', reason } as ServerImportLine);

/** What the page asked for, in order. */
const asked: string[] = [];
let known: readonly string[] = [];
function serve(files: readonly ServerMediaFile[], importFile: (what: string, signal: AbortSignal) => Response | Promise<Response>, more = {}) {
  asked.length = 0;
  globalThis.fetch = async (input, init = {}) => {
    const body = JSON.parse(String(init.body));
    if (input === SERVER_MEDIA_SCAN_PATH) return Response.json({ files, unsupported: 0, unreadable: 0, ...more });
    assert.equal(input, SERVER_IMPORT_PATH);
    assert.equal(body.projectId, 'p1');
    known = body.knownHashes;
    const what = body.url ?? body.path;
    asked.push(what);
    return importFile(what, init.signal!);
  };
}
function pool(already: readonly MediaAsset[] = []) {
  const added: MediaAsset[] = [];
  const folders = new Map<string, string>();
  const target: ImportTarget = {
    fps: 30, folderId: 'open', assets: () => already, addAsset: (asset) => added.push(asset),
    createFolder(name, parent) {
      const id = `${parent}/${name}`;
      folders.set(id, name);
      return id;
    },
  };
  return { added, folders, target };
}
const folder = { folder: 'NAS', paths: ['trip'] };

// A folder: subfolders become folders of the media pool. A lost connection only delays it.
{
  let losses = 0;
  serve([file('trip/a.png', ['trip']), file('trip/day 1/b.png', ['trip', 'day 1'])], (path) => (
    path.endsWith('b.png') && losses++ === 0 ? lost() : answer({ progress: null }, published(path))));
  const { added, folders, target } = pool();
  assert.equal(await importFromServer(folder, target), null);
  assert.deepEqual(added.map(({ name, folderId }) => [name, folderId]), [['a.png', 'open/trip'], ['b.png', 'open/trip/day 1']]);
  assert.deepEqual([...folders.keys()], ['open/trip', 'open/trip/day 1']);
  assert.deepEqual(asked, ['trip/a.png', 'trip/day 1/b.png', 'trip/day 1/b.png']);
  assert.equal(known.length, 1, 'the server hears what has just been imported');
  assert.deepEqual(activeUploads(), []);
}

// What is there already stays out: by its content, or for a very large file by its name, size and time.
{
  serve([file('trip/huge.mov', ['trip'], 9e9), file('trip/a.png', ['trip'])], () => answer({ duplicate: true }));
  const { added, folders, target } = pool([
    { sourceFilename: 'huge.mov', sourceSize: 9e9, sourceModifiedAt: 5 } as MediaAsset, { sourceContentHash: hashOf('a.png') } as MediaAsset,
  ]);
  assert.match((await importFromServer(folder, target))!, /2/);
  assert.deepEqual([asked, known, added.length, folders.size], [['trip/a.png'], [hashOf('a.png')], 0, 0]);
}

// One bad file does not stop the others, and the person reads which one it was and why.
{
  serve([file('bad.png'), file('good.png')], (path) => (path === 'bad.png' ? failure('unreadable', 'forbidden') : answer(published(path))), { unsupported: 3 });
  const { added, target } = pool();
  const message = (await importFromServer(folder, target))!;
  assert.deepEqual(added.map(({ name }) => name), ['good.png']);
  assert.match(message, /bad\.png/);
  assert.match(message, /1000/);
  assert.match(message, /3/);
}

// A NAS that is off or a full disk stops it: the next file would fail as well.
for (const [reason, code] of [['away', 'unavailable'], [undefined, 'storage_full']] as const) {
  serve([file('a.png'), file('b.png'), file('c.png')], (path) => (path === 'b.png' ? failure(reason!, code) : answer(published(path))));
  const { added, target } = pool();
  assert.match((await importFromServer(folder, target))!, /1 .*(NAS|磁盘空间)/);
  assert.deepEqual([asked, added.length], [['a.png', 'b.png'], 1]);
}

// Cancel, and leaving the project: the request ends, so the server stops as well. Nothing more is added.
for (const stop of [() => activeUploads()[0]!.cancel(), () => goTo('#/')]) {
  let ended = false;
  serve([file('a.png'), file('b.png')], (path, signal) => (path === 'a.png' ? answer(published(path)) : new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { ended = true; reject(signal.reason); });
  })));
  const { added, target } = pool();
  const importing = importFromServer(folder, target);
  await until(() => asked.length === 2);
  stop();
  assert.match((await importing)!, /1/);
  assert.deepEqual([ended, added.length, activeUploads().length], [true, 1, 0]);
  goTo('#/editor/p1');
}

// A link shows how far it is. It is not asked for twice, because it may work only once.
{
  const ratios = new Set<number>();
  serve([], async () => new Response(new ReadableStream({
    async start(controller) {
      for (const line of [{ progress: 0.5 }, published('x.png')]) {
        controller.enqueue(new TextEncoder().encode(`${JSON.stringify(line)}\n`));
        await until(() => { activeUploads().forEach(({ ratio }) => ratios.add(ratio)); return 'published' in line || ratios.has(0.5); });
      }
      controller.close();
    },
  })));
  const { added, target } = pool();
  assert.equal(await importFromServer({ url: 'https://files.invalid/x.png' }, target), null);
  assert.deepEqual([asked, added[0]!.folderId], [['https://files.invalid/x.png'], 'open']);
  serve([], () => lost());
  assert(await importFromServer({ url: 'https://files.invalid/x.png' }, target));
  assert.equal(asked.length, 1);
}
console.log('serverImport.verify: ok');
process.exit();
