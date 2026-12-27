// "Import from a link" through the web listener: the server downloads for its admins only, and stops when the
// page goes away. A small program stands in for yt-dlp and a local server for the internet.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { LinkEvent } from '../../shared/link-import.ts';
import { YT_DLP_VERSION } from '../../shared/yt-dlp-release.ts';
import { createHeadlessApi } from '../headless/http.ts';
import { PUBLIC_ADDRESS, startInternet, writeProgram } from '../link-import/test-support.ts';
import { uploadDir } from '../media-dir.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

const site = `http://${PUBLIC_ADDRESS}`;
let held: ServerResponse | undefined;
const internet = await startInternet((req, res) => {
  if (req.url === '/part.mp4') {
    held = res.writeHead(200, { 'content-length': 1000 });
    // Not at once, because progress is only told four times a second, and nothing comes after this.
    return setTimeout(() => held!.write(Buffer.alloc(500)), 400);
  }
  if (req.headers['user-agent']?.startsWith('openchatcut')) return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
  return res.end(JSON.stringify({ title: 'Film', formats: [{ url: `${site}/part.mp4`, ext: 'mp4', vcodec: 'avc1', acodec: 'mp4a', filesize: 1000 }] }));
});
const notes = join(TEST_ROOT, 'notes');
process.env.HTTPS_PROXY = process.env.HTTP_PROXY = internet.proxyUrl;
process.env.OPENCHATCUT_YTDLP_BUILTIN = writeProgram(join(TEST_ROOT, 'yt-dlp'), YT_DLP_VERSION, notes);
await initializeSqliteProjectStore();

const accounts = new TestAccounts();
const admin = accounts.add('admin', true);
const member = accounts.add('member');
const viewer = accounts.add('viewer');
accounts.roles.set('id-member p1', 'owner');
accounts.roles.set('id-viewer p1', 'viewer');
const server = await createWebServer({
  api: createHeadlessApi(), accounts, sessionToken, handleLogin: async () => false, handleProjectStore: async () => {},
  mediaRoutes: [], origin: ORIGIN, distDir: DIST,
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = webClient((server.address() as AddressInfo).port);

for (const [options, status] of [
  [{ token: undefined }, 401], [{ token: member }, 403], [{ token: viewer }, 403],
  [{ token: admin, headers: { origin: 'https://other.example' } }, 403], [{ token: admin, headers: { 'sec-fetch-site': 'cross-site' } }, 403],
] as const) {
  for (const path of ['', '/', '/inspect', '/tool']) {
    assert.equal((await call(`/api/import-url${path}`, { ...options, body: { url: `${site}/film` } })).status, status, `${path} ${JSON.stringify(options)}`);
  }
}
for (const token of [member, viewer]) assert.equal((await call('/api/import-url/tool', { token })).status, 403);
assert.equal(existsSync(notes), false, 'nothing was started for them');
assert.deepEqual(internet.visited, []);

assert.deepEqual((await call('/api/import-url/tool', { token: admin })).json, { version: YT_DLP_VERSION, source: 'built-in', canUpdate: true });
const looked = await call('/api/import-url/inspect', { token: admin, body: { url: `${site}/film` } });
assert.deepEqual([looked.status, looked.json.preview.title], [200, 'Film']);

// The progress comes line by line, and a closed page stops the program.
const events: LinkEvent[] = [];
await call('/api/import-url', {
  token: admin, body: { url: `${site}/film` }, headers: { accept: 'application/x-ndjson' },
  onAnswer: (res) => {
    res.on('data', (chunk: Buffer) => {
      events.push(...chunk.toString().trim().split('\n').map((line) => JSON.parse(line) as LinkEvent));
      if (events.some((event) => 'progress' in event && event.progress.ratio === 0.5)) res.destroy();
    });
  },
});
assert(events.some((event) => 'progress' in event && event.progress.ratio === 0.5), JSON.stringify(events));
const stopped = async () => held!.destroyed && !readdirSync(uploadDir()).some((name) => name.startsWith('.link-'));
for (const end = Date.now() + 20_000; !await stopped(); await sleep(50)) assert(Date.now() < end, 'the download goes on without the page');

internet.close();
console.log('link-import.verify: ok');
process.exit();
