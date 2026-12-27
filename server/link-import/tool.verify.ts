// Which yt-dlp is used, and how a new one gets in: only with the checksum of its release, only if it starts,
// and never at the cost of the one that works.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareYtDlpVersions, isYtDlpVersion, YT_DLP_ASSETS, YT_DLP_DOWNLOADS, YT_DLP_LATEST, YT_DLP_VERSION, ytDlpAsset } from '../../shared/yt-dlp-release.ts';
import { fakeProgram, writeProgram } from './test-support.ts';
import { currentTool, ensureTool, toolFolder, toolStatus, ToolUpdateError, updateTool, type ToolSources } from './tool.ts';

const asset = ytDlpAsset(process.platform, process.arch)!;
const notes = join(TEST_ROOT, 'notes');
const signal = new AbortController().signal;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// ---- The versions and pins themselves
for (const { name, bytes, sha256: sum } of Object.values(YT_DLP_ASSETS)) {
  assert.match(sum, /^[\da-f]{64}$/);
  assert(bytes > 10_000_000 && /^yt-dlp[\w.]*$/.test(name));
}
assert.deepEqual(['2026.12.12', '2026.1.2.3', 'latest', '../2026.12.12', '2026.12.12\n', null].map(isYtDlpVersion), [true, true, false, false, false, false]);
assert.deepEqual([['2026.12.12', '2026.12.2'], ['2026.12.12', '2027.1.1'], ['2026.12.12', '2026.12.12.1'], ['2026.1.1', '2026.01.01']]
  .map(([a, b]) => Math.sign(compareYtDlpVersions(a!, b!))), [1, -1, -1, 0]);

// ---- A release site
let latest = '';
let listed = '';
const files = new Map<string, Buffer>();
const asked: string[] = [];
const release = (version: string, program = fakeProgram(version, notes), sum = sha256(program)) => {
  latest = version;
  listed = `${'0'.repeat(64)}  yt-dlp.tar.gz\n${sum}  ${asset.name}\n${'1'.repeat(64)}  ${asset.name}.zip\n`;
  files.set(version, program);
};
const sources = (pinned?: { version: string; program: Buffer; sha256?: string }): ToolSources => ({
  fetch: async (url) => {
    asked.push(url);
    if (url === YT_DLP_LATEST) return Response.json({ tag_name: latest });
    const [version, name] = url.slice(YT_DLP_DOWNLOADS.length + 1).split('/');
    if (name === 'SHA2-256SUMS' && version === latest) return new Response(listed);
    const program = files.get(version!);
    return name === asset.name && program ? new Response(new Uint8Array(program)) : new Response('', { status: 404 });
  },
  pinned: pinned
    ? { version: pinned.version, asset: { name: asset.name, bytes: pinned.program.length, sha256: pinned.sha256 ?? sha256(pinned.program) } }
    : { version: YT_DLP_VERSION, asset },
});
const refused = (work: Promise<unknown>, reason: ToolUpdateError['reason']) => assert.rejects(work, (error: unknown) => {
  assert(error instanceof ToolUpdateError);
  assert.equal(error.reason, reason, error.message);
  return true;
});
const versions = () => (existsSync(toolFolder()) ? readdirSync(toolFolder()).sort() : []);

// ---- As in the desktop app: nothing there, so it comes on first use, if it is the right one
assert.deepEqual(await toolStatus(), { version: null, source: null, canUpdate: true });
const first = fakeProgram('2026.01.01', notes);
files.set('2026.01.01', first);
await refused(ensureTool(signal, undefined, sources({ version: '2026.01.01', program: first, sha256: '2'.repeat(64) })), 'checksum');
assert.deepEqual([versions(), await currentTool()], [[], null], 'what has the wrong checksum is gone, and was never started');
assert.equal(existsSync(notes), false);
const ratios: number[] = [];
const [tool, same] = await Promise.all([1, 2].map(() => (
  ensureTool(signal, ({ ratio = 0 }) => ratios.push(ratio), sources({ version: '2026.01.01', program: first })))));
assert.equal(ratios.at(-1), 1);
assert.deepEqual(same, tool);
assert.deepEqual(tool, { path: join(toolFolder(), '2026.01.01', asset.name), version: '2026.01.01', source: 'updated' });
assert.equal(asked.filter((url) => url.includes('2026.01.01/yt-dlp')).length, 2, 'two at once fetch it only once');

// ---- As in the server image: the built-in one, and updates beside it
const builtIn = writeProgram(join(TEST_ROOT, 'built-in'), YT_DLP_VERSION, notes);
process.env.OPENCHATCUT_YTDLP_BUILTIN = builtIn;
assert.deepEqual(await currentTool(), { path: builtIn, version: YT_DLP_VERSION, source: 'built-in' }, 'a newer image wins over an old download');

release('2027.02.01');
assert.deepEqual(await updateTool(signal, undefined, sources()), { version: '2027.02.01', source: 'updated', canUpdate: true, updated: true });
assert.equal((await ensureTool(signal, undefined, sources())).version, '2027.02.01');
assert.equal((await updateTool(signal, undefined, sources())).updated, false, 'it is the newest already');

// A new one that is not what the release says, that does not start, or that lies about its version, changes nothing.
const updated = await currentTool();
const kept = versions();
release('2027.03.01', undefined, '3'.repeat(64));
await refused(updateTool(signal, undefined, sources()), 'checksum');
release('2027.03.01');
listed = listed.replace(asset.name, 'another');
await refused(updateTool(signal, undefined, sources()), 'checksum');
release('2027.03.01', Buffer.from('#!/bin/sh\nexit 1\n'));
await refused(updateTool(signal, undefined, sources()), 'broken');
release('2027.03.01', fakeProgram('2020.01.01', notes));
await refused(updateTool(signal, undefined, sources()), 'broken');
release('2027.03.01');
files.delete('2027.03.01');
await refused(updateTool(signal, undefined, sources()), 'unreachable');
latest = '../../2028.01.01';
await refused(updateTool(signal, undefined, sources()), 'unreachable');
latest = '2025.01.01';
assert.equal((await updateTool(signal, undefined, sources())).version, '2027.02.01', 'never back to an older one');
assert.deepEqual([await currentTool(), versions()], [updated, kept]);

// Only the one from before stays, for an import that is still running with it.
release('2027.04.01');
await updateTool(signal, undefined, sources());
assert.deepEqual(versions(), ['2027.02.01', '2027.04.01', 'current.json']);

// Damaged on the disk: back to the built-in one, by itself.
const path = (await currentTool())!.path;
const bytes = readFileSync(path);
bytes[bytes.length - 2]! ^= 1;
writeFileSync(path, bytes);
assert.equal((await currentTool())!.source, 'built-in');
writeFileSync(join(toolFolder(), 'current.json'), '{');
assert.equal((await currentTool())!.source, 'built-in');

// ---- What the operator chose overrides everything, and the app leaves it alone
process.env.OPENCHATCUT_YTDLP_PATH = builtIn;
assert.deepEqual(await toolStatus(), { version: null, source: 'override', canUpdate: false });
await refused(updateTool(signal, undefined, sources()), 'unsupported');
process.env.OPENCHATCUT_YTDLP_PATH = join(TEST_ROOT, 'nowhere');
await assert.rejects(currentTool(), /OPENCHATCUT_YTDLP_PATH/);

console.log('yt-dlp tool verify: ok');
