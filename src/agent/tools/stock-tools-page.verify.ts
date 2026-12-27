// The import tools take the page of a video too. What comes back decides the kind, the name and the source,
// the video goes through the usual compatibility step, and what yt-dlp could not get never enters the pool.
import assert from 'node:assert/strict';
import { makeDraft } from '../../editor/store';
import { docFromTimeline } from '../../persist/projectStore';
import type { AgentContext } from '../context';
import { AGENT_TOOL_TIMEOUTS } from '../api-attempt';
import { execStockTool } from './stock-tools';

const draft = makeDraft(docFromTimeline({ fps: 30, width: 1920, height: 1080, items: [], selectedId: null, assets: [] }));
const ctx: AgentContext = {
  commands: draft.commands, getState: draft.getState, getDoc: draft.getDoc, getCreativeMode: () => null, templates: [], audio: [],
};
const PAGE = 'https://video.example/watch?v=1';
interface Row { success: boolean; assetId?: string; name?: string; type?: string; error?: string; sourcePage?: string }
interface Batch { failed: number; succeeded: number; results: Row[] }

const requests: Array<{ path: string; body: Record<string, unknown>; signal?: AbortSignal | null }> = [];
let imported: () => Promise<Response> | Response;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (path: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  requests.push({ path, body, signal: init?.signal });
  if (path === '/api/import-url') return imported();
  assert.equal(path, '/api/normalize-media');
  return Response.json({
    path: '/media/uploads/converted.mp4', required: true, mode: 'transcode', sourceBytes: 1, estimatedAdditionalBytes: 1, reason: 'codec', reused: false,
    width: 1920, height: 1080, durationSeconds: 12,
  });
}) as typeof fetch;
const page = (path: string, more: object = {}) => () => Response.json({
  ok: true, path, filename: 'A lake.webm', title: 'A lake', sourcePage: 'https://video.example/1', sourceUrl: PAGE,
  probe: { durationSeconds: 12, width: 3840, height: 2160, hasAudioTrack: true, hasVideoTrack: true, qualityRisks: [] }, ...more,
});
const assetOf = ({ results: [row] }: Batch) => draft.getDoc().assets.find(({ id }) => id === row!.assetId)!;

try {
  // A page, without a type and even with one that does not fit.
  imported = page('/media/uploads/1.webm');
  const video = await execStockTool('download_media', { url: PAGE, quality: 'best' }, ctx) as Batch;
  assert.equal(video.succeeded, 1, JSON.stringify(video));
  assert.equal(video.results[0]!.sourcePage, 'https://video.example/1');
  const { name, sourceFilename, sourcePage, kind, src, durationInFrames } = assetOf(video);
  assert.deepEqual({ name, sourceFilename, sourcePage, kind, src, durationInFrames }, {
    name: 'A lake', sourceFilename: 'A lake.webm', sourcePage: 'https://video.example/1', kind: 'video', src: '/media/uploads/converted.mp4', durationInFrames: 360,
  });
  assert.deepEqual(requests.splice(0).map(({ path, body }) => [path, body.quality]), [
    ['/api/import-url', 'best'], ['/api/normalize-media', undefined], ['/api/normalize-media', undefined],
  ]);

  imported = page('/media/uploads/2.m4a', { probe: { durationSeconds: 12, hasAudioTrack: true, hasVideoTrack: false, qualityRisks: [] } });
  const sound = await execStockTool('import_url_asset', { url: PAGE, kind: 'audio', name: 'Waves' }, ctx) as { ok: boolean; asset: { kind: string; name: string } };
  assert.deepEqual([sound.ok, sound.asset.kind, sound.asset.name], [true, 'audio', 'Waves']);
  assert.deepEqual(requests.splice(0).map(({ path, body }) => [path, body.quality]), [['/api/import-url', 'audio']], 'only the sound, and nothing to convert');

  imported = page('/media/uploads/3.m4a');
  assert.equal(assetOf(await execStockTool('push_asset', { filePath: PAGE, type: 'video' }, ctx) as Batch).kind, 'audio', 'the file decides');
  assert.equal(requests.splice(0)[0]!.body.quality, '1080p', 'the quality that needs no conversion');

  // Never a remote source that cannot play.
  const count = draft.getDoc().assets.length;
  for (const code of ['login', 'unavailable', 'outdated', 'too_large']) {
    imported = () => Response.json({ ok: false, error: `because of ${code}`, code });
    const { results: [row] } = await execStockTool('download_media', { url: PAGE, type: 'video' }, ctx) as Batch;
    assert.deepEqual([row!.success, row!.error], [false, `because of ${code}`]);
  }
  assert.equal(draft.getDoc().assets.length, count);
  // A media file over the limit may still stream, as before.
  imported = () => Response.json({ ok: false, error: 'too large', code: 'too_large' }, { status: 413 });
  assert.equal((await execStockTool('download_media', { url: 'https://cdn.example/big.mp4' }, ctx) as Batch).succeeded, 1);

  // Whoever stops the run stops the download, and gets no asset for it.
  requests.length = 0;
  const run = new AbortController();
  imported = () => new Promise((_resolve, reject) => {
    requests[0]!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    run.abort(new Error('stopped'));
  });
  const before = draft.getDoc().assets.length;
  await assert.rejects(execStockTool('download_media', { url: PAGE, type: 'video' }, ctx, { signal: run.signal }), /stopped/);
  assert.equal(draft.getDoc().assets.length, before);
} finally {
  globalThis.fetch = originalFetch;
}
for (const name of ['download_mediaMs', 'push_assetMs', 'import_url_assetMs'] as const) assert(AGENT_TOOL_TIMEOUTS.tools[name] > 30 * 60_000);
console.log('stock-tools-page.verify: ok');
