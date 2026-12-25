// "Connect to a server" without Electron: which addresses the app opens, and which certificates it believes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parseServerAddress } from './server-address.ts';
import { rootOf, TrustedServers } from './server-trust.ts';
import {
  leaf, middle, otherLeaf, otherMiddle, otherRoot, renewedLeaf, renewedMiddle, root,
} from './server-trust.verify-fixtures.ts';

// ── Addresses ──
for (const [typed, origin] of [
  ['192.168.1.20', 'https://192.168.1.20'],
  [' nas.tail1234.ts.net ', 'https://nas.tail1234.ts.net'],
  ['nas.local:8443', 'https://nas.local:8443'],
  ['Edit.Example.com/', 'https://edit.example.com'],
  ['https://edit.example.com/login?x#/editor/1', 'https://edit.example.com'],
  ['[fd00::20]', 'https://[fd00::20]'],
  ['localhost:5201', 'http://localhost:5201'],
  ['http://127.0.0.1:5201', 'http://127.0.0.1:5201'],
  ['https://localhost', 'https://localhost'],
] as const) assert.deepEqual(parseServerAddress(typed), { origin, url: `${origin}/` }, typed);
assert.deepEqual(parseServerAddress('https://edit.example.com/invite#anna.c0de'),
  { origin: 'https://edit.example.com', url: 'https://edit.example.com/invite#anna.c0de' }, 'an invitation opens as it was sent');
for (const typed of ['', ' ', 'my server', '192.168.1', '3232235796', 'http://192.168.1.20', 'http://localhost.example.com', 'http://127.0.0.1.nip.io',
  'https://anna:secret@edit.example.com', 'anna@edit.example.com', 'file:///etc/hosts', 'javascript:alert(1)', 'ftp://nas.local', 'https://']) {
  assert.equal(parseServerAddress(typed), null, typed);
}

// ── Chains ──
const HOST = '127.0.0.1';
assert.equal(rootOf([leaf, middle, root], HOST), root);
assert.equal(rootOf([leaf, root, middle], HOST), root, 'in any order');
assert.equal(rootOf([leaf, middle], HOST), middle, 'what the server does not show is not guessed');
assert.equal(rootOf([leaf, middle, otherRoot], HOST), middle, 'the same name proves nothing');
assert.equal(rootOf([leaf], HOST), leaf);
assert.equal(rootOf([leaf, middle, root], 'localhost'), root);
assert.equal(rootOf([leaf, middle, root], '192.168.1.20'), null, 'for another address');
assert.equal(rootOf([leaf, middle, root], 'other.test'), null, 'for another name');
assert.equal(rootOf([leaf, middle, root], HOST, Date.UTC(2024, 0)), null, 'not valid yet');
assert.equal(rootOf([leaf, middle, root], HOST, Date.UTC(2100, 0)), null, 'expired');

// ── What is remembered ──
const folder = mkdtempSync(join(tmpdir(), 'occ-server-trust-'));
try {
  const file = join(folder, 'profile', 'trusted-servers.json');
  const origin = `https://${HOST}`;
  const servers = new TrustedServers(file);
  assert.equal(servers.accepts(origin, [leaf, middle], HOST), false);
  servers.trust(origin, root);
  for (const known of [servers, new TrustedServers(file)]) {
    assert.equal(known.has(origin), true);
    assert.equal(known.accepts(origin, [leaf, middle], HOST), true);
    assert.equal(known.accepts(origin, [renewedLeaf, renewedMiddle], HOST), true, 'Caddy renews both every week');
    assert.equal(known.accepts(origin, [renewedLeaf, middle], HOST), false, 'a chain with a gap');
    assert.equal(known.accepts(origin, [otherLeaf, otherMiddle], HOST), false);
    assert.equal(known.accepts(origin, [otherLeaf, otherMiddle, root], HOST), false, 'the accepted root beside a chain that does not lead to it');
    assert.equal(known.accepts(origin, [leaf, middle], '192.168.1.20'), false);
    assert.equal(known.accepts(`${origin}:8443`, [leaf, middle], HOST), false, 'another server on the same machine');
  }
  servers.trust(origin, otherRoot);
  assert.equal(new TrustedServers(file).accepts(origin, [leaf, middle], HOST), false, 'a server has one certificate, not a list');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object), [origin]);
  writeFileSync(file, '{"https://127.0.0.1":');
  const { warn } = console;
  console.warn = () => undefined;
  assert.equal(new TrustedServers(file).has(origin), false, 'a damaged file means asking again');
  console.warn = warn;

  // ── What the server prints to compare ── with a stand-in for docker. A server is never Windows.
  if (process.platform !== 'win32') {
    writeFileSync(join(folder, 'docker'), `#!/bin/sh\ncat <<'EOF'\n${root}EOF\n`, { mode: 0o755 });
    const printed = execFileSync('sh', [join(import.meta.dirname, '../docker/web-fingerprint.sh')], {
      encoding: 'utf8', env: { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}` },
    });
    assert.equal(printed.replaceAll('\n', ''), root.fingerprint256);
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
console.log('server-trust.verify: addresses, chains and remembered servers, printed fingerprint passed');
