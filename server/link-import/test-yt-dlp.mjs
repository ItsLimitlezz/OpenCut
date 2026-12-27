// Stands in for yt-dlp in the verifies: it takes the same arguments, goes through --proxy, follows
// redirects by itself, and prints what the real one prints. What a page "contains" is the JSON that the
// address gives. test-support.ts makes a program of it that knows its own version and where to take notes.
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';

const { version, notes } = globalThis.FAKE;
const args = process.argv.slice(2);
const after = (name) => args[args.indexOf(name) + 1];
const fail = (message) => { console.error(`ERROR: ${message}`); process.exit(1); };
appendFileSync(notes, `${JSON.stringify({ args, env: process.env, cwd: process.cwd(), pid: process.pid })}\n`);
// Like the real one, which unpacks itself there.
mkdirSync(join(process.env.TMPDIR, `_MEI${process.pid}`));

if (args.includes('--version')) {
  console.log(version);
  process.exit(0);
}

const proxy = new URL(after('--proxy'));
function open(address, hops = 0) {
  return new Promise((resolve) => {
    request({ host: proxy.hostname, port: proxy.port, path: address, headers: { host: new URL(address).host }, agent: false }, (answer) => {
      const { location } = answer.headers;
      if (location && hops < 5) resolve(open(new URL(location, address).href, hops + 1));
      else if (answer.statusCode === 200) resolve(answer);
      else fail(`[generic] Unable to download webpage: HTTP Error ${answer.statusCode}: Refused`);
    }).once('error', (error) => fail(error.message)).end();
  });
}
async function text(address) {
  let all = '';
  for await (const chunk of (await open(address)).setEncoding('utf8')) all += chunk;
  return all;
}

if (args.includes('--dump-single-json')) {
  const address = args.at(-1);
  if (args.at(-2) !== '--') fail('no -- before the address');
  const page = JSON.parse(await text(address));
  if (page.error) fail(page.error);
  console.log(JSON.stringify({ webpage_url: address, ...page }));
  process.exit(0);
}

const info = JSON.parse(readFileSync(after('--load-info-json'), 'utf8'));
const formats = args.includes('-x') ? info.formats.filter(({ vcodec }) => vcodec === 'none') : info.formats;
const [out, temp] = args.flatMap((arg, index) => (arg === '-P' ? [args[index + 1]] : []));
const parts = temp.replace(/^temp:/, '');
mkdirSync(parts, { recursive: true });
mkdirSync(out, { recursive: true });
if (info.hangs) {
  // Something it started, which must go with it.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  appendFileSync(notes, `${JSON.stringify({ child: child.pid })}\n`);
}
const say = (line) => new Promise((resolve) => { process.stdout.write(`${line}\n`, resolve); });
await say(`OCC parts ${JSON.stringify(formats.length > 1 ? formats.map(({ filesize }) => filesize) : [])}`);
let name = '';
for (const { url, ext, filesize } of formats) {
  name = join(parts, `media.f${ext}.${ext}`);
  const file = createWriteStream(name);
  let bytes = 0;
  for await (const chunk of await open(url)) {
    file.write(chunk);
    bytes += chunk.length;
    await say(`OCC file ${JSON.stringify({ status: 'downloading', filename: name, downloaded_bytes: bytes, total_bytes: filesize })}`);
  }
  await new Promise((resolve) => { file.end(resolve); });
  await say(`OCC file ${JSON.stringify({ status: 'finished', filename: name, downloaded_bytes: bytes, total_bytes: filesize })}`);
}
await say('OCC finish {"status": "started"}');
if (info.skipped) process.exit(0);
renameSync(name, join(out, `media.${formats.at(-1).ext}`));
writeFileSync(join(parts, 'left-over'), '');
process.exit(0);
