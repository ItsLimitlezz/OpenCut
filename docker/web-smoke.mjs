// Goes through the web editor of a running server the way a browser does: invitation, login, a new project,
// an upload that breaks off, an edit, an export, its download, and logout. The link that `occ user add`
// prints comes on stdin, because it lets whoever has it in. docker/WEB.md explains `occ_server`:
//   occ_server user add smoke | node docker/web-smoke.mjs
// For a server with its own certificate, NODE_EXTRA_CA_CERTS=openchatcut.crt. It leaves the project in the
// trash and the account, which `occ_server user disable smoke` closes.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { text } from 'node:stream/consumers';

const invitation = new URL((await text(process.stdin)).trim());
const { origin } = invitation;
const [, login, code] = /^#(.+)\.([\w-]+)$/.exec(invitation.hash) ?? [];
assert(invitation.pathname === '/invite' && login && code, 'expected the link that `occ user add` prints on stdin');
const password = randomBytes(18).toString('base64url');
const API = '/api/headless/v1';

let cookie = '';
let user;
const request = (path, { headers, ...init } = {}) => fetch(origin + path, {
  redirect: 'manual', signal: AbortSignal.timeout(120_000), ...init,
  headers: { Origin: origin, ...(cookie && { Cookie: cookie }), ...(user && { 'x-openchatcut-user': user.id }), ...headers },
});
/** Expects a redirect to `location`, and keeps the cookie. */
async function submit(path, fields, location) {
  const response = await request(path, { method: 'POST', body: new URLSearchParams(fields) });
  assert.equal(response.status, 303, `${path} answered ${response.status}`);
  assert.equal(response.headers.get('location'), location);
  [cookie] = response.headers.getSetCookie()[0].split(';');
}
/** The status and the code of the error for a call that must not work. */
async function refused(path, init) {
  const response = await request(path, init);
  return [response.status, (await response.json()).error?.code];
}
async function call(name, args) {
  const response = await request(`${API}/${name}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  });
  const { result, error } = await response.json();
  assert(response.ok, `${name}: ${response.status} ${error?.code} ${error?.message}`);
  return result;
}

/** Two seconds of a tone, as a mono WAV file with 8000 samples a second. */
function tone() {
  const samples = 16_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) wav.writeInt16LE(Math.round(Math.sin(index / 3) * 12_000), 44 + index * 2);
  return wav;
}
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Nobody gets in without an account. The invitation opens the editor, and works once.
assert.deepEqual(await refused(`${API}/list_projects`, { method: 'POST', body: '{}' }), [401, 'unauthenticated']);
await submit('/invite', { code, password }, '/');
assert.equal((await request('/invite', { method: 'POST', body: new URLSearchParams({ code, password }) })).status, 410);
await submit('/logout', {}, '/login');
await submit('/login', { login, password }, '/');

// The page says for whom it is, and its scripts are there.
const page = await (await request('/')).text();
const content = /<meta name="openchatcut-hosted" content="([^"]*)"/.exec(page)?.[1];
assert(content, 'the page does not say that it is hosted');
({ user } = JSON.parse(content.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')));
assert.equal(user.login, login);
const script = await request(/<script[^>]* src="([^"]+)"/.exec(page)[1].replace(/^\.?\/?/, '/'));
assert.equal(script.status, 200);
assert.match(script.headers.get('content-type'), /javascript/);
if (!user.isAdmin) {
  for (const path of ['/api/keys', '/api/skills']) assert.equal((await request(path)).status, 403, path);
}
assert.equal((await request('/api/external-agent/sessions')).status, 403);
// An older window of somebody else who used this browser.
assert.equal((await request(`${API}/list_projects`, {
  method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'x-openchatcut-user': randomUUID() },
})).ok, false);

const { projectId } = await call('create_project', { name: 'Web smoke', width: 320, height: 180, fps: 24 });
try {
  // An upload goes on after the half that arrived.
  const wav = tone();
  const { upload } = await call('create_upload', { projectId, fileName: 'tone.wav', sizeBytes: wav.length });
  const uploadId = upload.id;
  const put = (offset, end) => request(`${API}/uploads/${projectId}/${uploadId}?offset=${offset}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: wav.subarray(offset, end),
  });
  const half = wav.length / 2;
  assert.equal((await put(0, half)).status, 200);
  assert.equal((await put(0, half)).status, 409);
  assert.equal((await call('get_upload', { projectId, uploadId })).upload.receivedBytes, half);
  assert.equal((await put(half)).status, 200);
  await call('complete_upload', { projectId, uploadId, sha256: sha256(wav) });
  const { src, metadata } = await call('publish_upload', { projectId, uploadId });
  assert.equal(metadata.kind, 'audio');
  const part = await request(src, { headers: { Range: 'bytes=0-3' } });
  assert.deepEqual([part.status, await part.text()], [206, 'RIFF']);

  // Open, edit and save as the only window that may.
  const clientId = randomUUID();
  const { doc, revision, role } = await call('open_project', { projectId });
  assert.equal(role, 'owner');
  const { epoch } = await call('claim_writer', { projectId, clientId, expectedRevision: revision });
  const [timeline] = doc.timelines;
  timeline.items.push(
    { id: 'title', track: 'track_v1', kind: 'text', name: 'Title', startFrame: 0, durationInFrames: 48, props: { text: 'Web' } },
    { id: 'tone', track: 'track_a1', kind: 'audio', name: 'tone.wav', src, startFrame: 0, durationInFrames: 48 },
  );
  await call('save_project', { projectId, clientId, epoch, expectedRevision: revision, doc });
  await call('release_writer', { projectId, clientId, epoch });
  assert.equal((await call('open_project', { projectId })).doc.timelines[0].items.length, 2);

  // The export is a job of the server. The first one can take minutes, because it prepares the renderer.
  const { job: { id: jobId } } = await call('start_export', { projectId, name: 'Web smoke' });
  let job;
  do ({ job } = await call('get_job', { projectId, jobId, waitSeconds: 25 }));
  while (job.status === 'queued' || job.status === 'running');
  assert.equal(job.status, 'completed', job.error?.message);
  const { artifacts: [artifact] } = await call('list_artifacts', { projectId });
  assert.equal(artifact.id, job.artifactId);
  const download = await request(artifact.downloadPath);
  assert.match(download.headers.get('content-disposition'), /^attachment;.*Web smoke\.mp4/);
  const video = Buffer.from(await download.arrayBuffer());
  assert.deepEqual([video.length, sha256(video)], [artifact.sizeBytes, artifact.sha256]);
  assert.equal(video.toString('latin1', 4, 8), 'ftyp');
  await call('delete_artifact', { projectId, artifactId: artifact.id });

  // After the logout, the cookie that a thief may have kept opens nothing.
  const kept = cookie;
  await submit('/logout', {}, '/login');
  cookie = kept;
  assert.deepEqual(await refused(artifact.downloadPath), [401, 'unauthenticated']);
  assert.equal((await request(src)).status, 401);
} finally {
  await submit('/login', { login, password }, '/');
  await call('update_project', { projectId, trashed: true });
  await submit('/logout', {}, '/login');
}
console.log('Web invitation, login, upload, edit, export, download and logout passed.');
