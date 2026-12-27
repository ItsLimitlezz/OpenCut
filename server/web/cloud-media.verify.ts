// The second copy of the media in R2: every file gets there once, also after the bucket was out of reach, and one
// that the server has lost comes back when somebody opens it.
import { TEST_ROOT } from '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHeadlessApi } from '../headless/http.ts';
import { seedKeystore } from '../keystore.ts';
import { uploadDir } from '../media-dir.ts';
import { initializeSqliteProjectStore } from '../storage/sqlite-store.ts';
import { copyMediaToCloud } from './cloud-media.ts';
import { mediaRoutes } from './media-routes.ts';
import { createWebServer } from './server.ts';
import { DIST, ORIGIN, sessionToken, TestAccounts, webClient } from './test-web.ts';

// A bucket in this process instead of Cloudflare.
const bucket = new Map<string, Buffer>();
const sent: string[] = [];
let isOnline = true;
S3Client.prototype.send = (async (command: unknown) => {
  if (!isOnline) throw new Error('the bucket is out of reach');
  if (command instanceof PutObjectCommand) {
    const { Bucket, Key, Body } = command.input;
    bucket.set(`${Bucket}/${Key}`, await buffer(Body as Readable));
    sent.push(Key!.slice('uploads/'.length));
    return {};
  }
  assert(command instanceof GetObjectCommand);
  const found = bucket.get(`${command.input.Bucket}/${command.input.Key}`);
  if (!found) throw Object.assign(new Error('no such key'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
  return { Body: Readable.from([found]), ContentLength: found.length, ContentType: 'image/png' };
}) as never;

const files = uploadDir();
mkdirSync(join(files, '.previews'), { recursive: true });
const old = Date.now() / 1000 - 60;
const put = (name: string, content: string, at = old) => { writeFileSync(join(files, name), content); utimesSync(join(files, name), at, at); };
put('photo.png', 'photo');
put('voice.wav', 'voice');
put('.unfinished.part', 'x');
put('.previews/light.mp4', 'x');
put('fresh.png', 'still being written', Date.now() / 1000);
/** What a look at the folder has copied. */
const copied = async () => {
  sent.length = 0;
  const { error } = console;
  console.error = () => undefined;
  await copyMediaToCloud();
  console.error = error;
  return [...sent].sort();
};

assert.deepEqual(await copied(), [], 'without a bucket nothing goes anywhere');
const R2 = { R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'b', R2_SECRET_ACCESS_KEY: 'c', R2_BUCKET: 'first' };
seedKeystore({ ...R2, R2_ENABLED: '0' });
assert.deepEqual(await copied(), [], 'nor when it is switched off');
seedKeystore(R2);
isOnline = false;
assert.deepEqual(await copied(), []);
isOnline = true;
assert.deepEqual(await copied(), ['photo.png', 'voice.wav'], 'what did not get through is tried again');
assert.deepEqual(await copied(), [], 'nothing goes twice');
put('voice.wav', 'converted', old + 10);
put('fresh.png', 'done');
assert.deepEqual(await copied(), ['fresh.png', 'voice.wav'], 'what has changed goes again');
assert.equal(String(bucket.get('first/uploads/voice.wav')), 'converted');
seedKeystore({ ...R2, R2_BUCKET: 'second' });
assert.deepEqual(await copied(), ['fresh.png', 'photo.png', 'voice.wav'], 'another bucket has nothing yet');

// Somebody opens a file that is only in the bucket.
await initializeSqliteProjectStore();
const accounts = new TestAccounts();
const token = accounts.add('admin', true);
const server = await createWebServer({
  api: createHeadlessApi(), accounts, sessionToken, handleLogin: async () => false, handleProjectStore: async () => {},
  mediaRoutes, origin: ORIGIN, distDir: DIST,
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const call = webClient((server.address() as AddressInfo).port);
rmSync(join(files, 'photo.png'));
const answer = await call('/media/uploads/photo.png', { token });
assert.deepEqual([answer.status, answer.text, existsSync(join(files, 'photo.png'))], [200, 'photo', true]);
assert.equal((await call('/media/uploads/nowhere.png', { token })).status, 404);
assert(existsSync(join(TEST_ROOT, 'library/headless/cloud-media.json')));
console.log('cloud-media.verify: every file goes to the bucket once, and a lost one comes back');
process.exit();
