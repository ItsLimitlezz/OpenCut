import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RenderInternals } from '@remotion/renderer';
import '../../remotion/linked-media.mjs';
import { materializeServerExportMedia } from './export-media-plan.ts';

const root = await mkdtemp(join(tmpdir(), 'openchatcut-export-reference-'));
const uploads = join(root, 'uploads');
const publicDirectory = join(root, 'public');
const source = join(root, 'external drive', 'camera original.mp4');

try {
  await mkdir(join(root, 'external drive'), { recursive: true });
  await mkdir(uploads, { recursive: true });
  await mkdir(publicDirectory, { recursive: true });
  await writeFile(source, 'referenced video');
  await writeFile(join(dirname(source), 'private.mp4'), 'nobody imported this');
  const project = {
    items: [{ id: 'clip', kind: 'video', src: '/media/uploads/reference.mp4' }],
  };
  const materialized = await materializeServerExportMedia(project, {
    uploadDirectory: uploads,
    publicDirectory,
    resolveUpload: (name) => name === 'reference.mp4' ? source : null,
    resolveUploadReference: (name) => name === 'reference.mp4' ? source : null,
    hydrateUpload: async () => null,
  });
  const renderSource = materialized.snapshot.items[0]!.src;
  assert.match(renderSource, /^\/media\/uploads\/export-references\//);
  assert.equal(
    await readFile(join(uploads, decodeURIComponent(renderSource.slice('/media/uploads/'.length))), 'utf8'),
    'referenced video',
    'the renderer must read the external file through a temporary link',
  );

  // The renderer's own file server gives a render this file, and nothing else of the folder.
  if (process.platform !== 'win32') {
    await symlink(source, join(uploads, 'link.mp4'));
    const { port, close } = await RenderInternals.serveStatic(uploads, {
      port: null, downloadMap: RenderInternals.makeDownloadMap(null), remotionRoot: root, offthreadVideoThreads: 1, logLevel: 'error',
      indent: false, offthreadVideoCacheSizeInBytes: null, binariesDirectory: null, forceIPv4: true,
    });
    const get = async (path: string, range?: string) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: range ? { range } : {} });
      return [response.status, response.ok ? await response.text() : ''];
    };
    const path = renderSource.slice('/media/uploads'.length);
    assert.deepEqual(await get(path), [200, 'referenced video']);
    assert.deepEqual(await get(path, 'bytes=0-9'), [206, 'referenced']);
    assert.deepEqual(await get(`${path.slice(0, path.lastIndexOf('/'))}/private.mp4`), [404, '']);
    assert.deepEqual(await get('/link.mp4'), [404, ''], 'any other link stays closed');
    await close();
  }
  const [linkPath] = materialized.localPaths;
  assert.ok(linkPath);
  await materialized.cleanup();
  await assert.rejects(access(linkPath), { code: 'ENOENT' });
  assert.equal(await readFile(source, 'utf8'), 'referenced video', 'export cleanup must preserve the source');
} finally {
  await rm(root, { recursive: true, force: true });
}

process.stdout.write('export-reference-materialization.verify: reference render mapping and cleanup passed\n');
