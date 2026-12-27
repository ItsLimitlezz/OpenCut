import assert from 'node:assert/strict';
import { HOSTED_META } from '../../shared/hosted-editor';

// The page of a server, before any module reads it.
const page = JSON.stringify({ user: { id: 'u', login: 'ana', name: 'Ana', isAdmin: false } });
Object.assign(globalThis, {
  document: { querySelector: (selector: string) => (selector.includes(HOSTED_META) ? { getAttribute: () => page } : null) },
});
const wait = globalThis.setTimeout;
globalThis.setTimeout = ((work: () => void) => wait(work, 0)) as typeof setTimeout;

const { getPreviewSourceMode, setPreviewSourceMode, shouldAutoRequestPreviewProxy } = await import('./qualityPolicy');
const { requestPreviewProxy } = await import('./previewMedia');

assert.equal(getPreviewSourceMode(), 'auto', 'originals are too heavy to come from a server');
assert.equal(shouldAutoRequestPreviewProxy(), true);

const asked: string[] = [];
const ready = { status: 'ready', reason: 'high-resolution', previewSrc: '/api/preview-proxy-file?src=x&profile=720p' };
let answers: Array<object | null> = [];
globalThis.fetch = async (address) => {
  asked.push(String(address));
  const proxy = answers.shift();
  if (!proxy) throw new TypeError('connection lost');
  return Response.json({ proxy });
};

// The server answers at once while it makes the copy, so the browser asks again, also after a lost connection.
answers = [{ status: 'preparing' }, null, { status: 'preparing' }, ready];
await requestPreviewProxy('/media/uploads/a.mp4', true);
const query = '/api/preview-proxy?src=%2Fmedia%2Fuploads%2Fa.mp4&profile=720p';
assert.deepEqual(asked, [`${query}&force=1`, query, query, query], 'only the first request starts it anew');
await requestPreviewProxy('/media/uploads/a.mp4');
assert.equal(asked.length, 4, 'a finished copy is kept');

answers = [null, ready];
await requestPreviewProxy('/media/uploads/c.mp4');
assert.equal(asked.length, 6, 'a connection that is lost at once does not mark the video as broken');

setPreviewSourceMode('proxy');
answers = [ready];
await requestPreviewProxy('/media/uploads/b.mp4');
assert.match(asked.at(-1)!, /&profile=1080p$/);

console.log('previewHosted.verify: ok');
