// What the page makes of the answers of /api/import-url: progress line by line, errors in the words of the
// app, a cancel that hangs up, and an asset with the title and the address of the page.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { LINK_PROBLEMS, type ImportedLink, type LinkProgress } from '../../shared/link-import';
import { ALL_LOCALES, ensureLocaleDict, setLocale } from '../i18n/locale';
import {
  importLink, inspectLink, lengthText, LinkImportFailure, linkProblemText, looksLikeMediaFile, mayHelpToUpdate, recordOfLink, sizeText,
} from './linkImport';
import { importUploadedMedia } from './mobileImport';

const imported: ImportedLink = {
  ok: true, path: '/media/uploads/abc.webm', bytes: 1000, filename: 'Meer & Küste.webm', sourceUrl: 'https://video.example/1',
  title: 'Meer & Küste', sourcePage: 'https://video.example/watch/1', contentHash: 'a'.repeat(64),
} as ImportedLink;
let gone = 0;
const server = createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => { text += chunk; }).on('end', () => {
    const { url } = JSON.parse(text) as { url: string };
    res.once('close', () => { gone += Number(!res.writableEnded); });
    if (url === 'refused') return res.writeHead(403, { 'content-type': 'application/json' }).end('{"ok":false,"error":"Admins only."}');
    if (url === 'broken') return res.writeHead(502).end();
    const line = Buffer.from(`${JSON.stringify({ progress: { phase: 'download', ratio: 0.5, bytes: 500 } })}\n`);
    res.write(line.subarray(0, 20));
    // In the middle of a line, and of a letter that takes two bytes.
    const rest = Buffer.concat([line.subarray(20), Buffer.from(JSON.stringify(url === 'private' ? { ok: false, error: 'x', code: 'unavailable' } : imported))]);
    const cut = rest.indexOf(Buffer.from('ü')) + 1;
    setTimeout(() => res.write(rest.subarray(0, cut || 30)), 20);
    if (url !== 'endless') setTimeout(() => res.end(rest.subarray(cut || 30)), 40);
    return undefined;
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { fetch } = globalThis;
globalThis.fetch = (input, init) => fetch(new URL(String(input), `http://127.0.0.1:${(server.address() as AddressInfo).port}`), init);
const signal = new AbortController().signal;

const seen: LinkProgress[] = [];
assert.deepEqual(await importLink('ok', '720p', signal, (progress) => seen.push(progress)), imported);
assert.deepEqual(seen, [{ phase: 'download', ratio: 0.5, bytes: 500 }]);
await assert.rejects(inspectLink('private', signal), { name: 'LinkImportFailure', code: 'unavailable' });
await assert.rejects(inspectLink('refused', signal), { message: 'Admins only.' });
await assert.rejects(inspectLink('broken', signal), { message: 'HTTP 502' });

const stop = new AbortController();
await assert.rejects(importLink('endless', undefined, stop.signal, () => stop.abort()), { name: 'AbortError' });
for (let tries = 0; !gone && tries < 100; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 20); });
assert.equal(gone, 1, 'the server hears of the cancel');
server.close();

// Every problem that the server knows has words of its own, in every language.
for (const locale of ALL_LOCALES) {
  setLocale(locale);
  await ensureLocaleDict(locale);
  const texts = [...Object.keys(LINK_PROBLEMS), 'browser', 'checksum', 'broken'].map((code) => linkProblemText(new LinkImportFailure('from the server', code)));
  assert.equal(new Set(texts).size, texts.length, locale);
  assert(!texts.includes('from the server'), locale);
  if (locale !== 'zh') assert(texts.every((text) => !/\p{Script=Han}/u.test(text)), `${locale}: ${texts.find((text) => /\p{Script=Han}/u.test(text))}`);
}
assert.equal(linkProblemText(new LinkImportFailure('from the server', 'something new')), 'from the server');
assert(mayHelpToUpdate(new LinkImportFailure('', 'outdated')) && !mayHelpToUpdate(new LinkImportFailure('', 'login')) && !mayHelpToUpdate(new Error('x')));

// The asset has the title as its name. Its kind comes from the file that the server kept.
const record = recordOfLink({ ...imported, filename: 'clip.php' });
assert.deepEqual([record.name, record.path, record.title, record.sourcePage], ['clip.php.webm', imported.path, imported.title, imported.sourcePage]);
globalThis.Image = class { onerror: (() => void) | null = null; naturalWidth = 0; set src(_: string) { queueMicrotask(() => this.onerror?.()); } } as unknown as typeof Image;
const asset = await importUploadedMedia({ ...recordOfLink({ ...imported, path: '/media/uploads/abc.png', filename: 'Meer.png' }), folderId: 'f1' }, 30);
assert.deepEqual([asset.name, asset.sourceFilename, asset.sourcePage, asset.folderId, asset.src], ['Meer & Küste', 'Meer.png', imported.sourcePage, 'f1', '/media/uploads/abc.png']);

for (const link of ['https://a.example/x.mp4', ' https://a.example/a/b.MOV?sig=1 ']) assert(looksLikeMediaFile(link), link);
for (const link of ['https://www.youtube.com/watch?v=x.mp4', 'https://a.example/', 'x.mp4']) assert(!looksLikeMediaFile(link), link);
assert.deepEqual([sizeText(0), sizeText(2_340_000), sizeText(45_600_000), sizeText(2_100_000_000)], ['0.1 MB', '2.3 MB', '46 MB', '2.1 GB']);
assert.deepEqual([lengthText(9.6), lengthText(75), lengthText(3725)], ['0:10', '1:15', '1:02:05']);
console.log('linkImport.verify: ok');
process.exit();
