// "Connect to a server" in a real Electron, against servers with certificates of their own. Skipped where there is
// no Electron or no openssl. OCC_ELECTRON names a binary outside of node_modules.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

function electronBinary(): string | undefined {
  if (process.env.OCC_ELECTRON) return process.env.OCC_ELECTRON;
  const installed = 'node_modules/electron';
  if (!existsSync(join(installed, 'path.txt'))) return undefined;
  return join(installed, 'dist', readFileSync(join(installed, 'path.txt'), 'utf8').trim());
}

const electron = electronBinary();
if (!electron || !existsSync(electron) || spawnSync('openssl', ['version']).status !== 0) {
  console.log('server-window.verify: skipped, there is no Electron or no openssl here');
  process.exit(0);
}

const folder = mkdtempSync(join(tmpdir(), 'occ-server-window-'));
try {
  /** Signed by `issuer`, or by itself. */
  const certificate = (name: string, issuer: string | null, extensions: string, from = '20250101000000Z', to = '20990101000000Z') => {
    writeFileSync(join(folder, `${name}.cnf`), `[req]\ndistinguished_name=dn\n[dn]\n[v3]\nauthorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n${extensions}\n`);
    const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: folder, stdio: 'pipe' });
    openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}-key.pem`);
    // The names do not differ between two authorities, as with two servers that both run Caddy.
    openssl('req', '-new', '-key', `${name}-key.pem`, '-config', `${name}.cnf`, '-subj', `/CN=${name.split('-')[0]}`, '-out', `${name}.csr`);
    writeFileSync(join(folder, `${name}.db`), '');
    writeFileSync(join(folder, 'ca.cnf'), `[ca]\ndefault_ca=own\n[own]\ndatabase=${name}.db\nnew_certs_dir=.\nrand_serial=yes\ndefault_md=sha256\npolicy=any\n[any]\ncommonName=supplied\n`);
    openssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-extfile', `${name}.cnf`, '-extensions', 'v3', '-in', `${name}.csr`, '-out', `${name}.pem`,
      '-startdate', from, '-enddate', to, '-keyfile', `${issuer ?? name}-key.pem`, ...(issuer ? ['-cert', `${issuer}.pem`] : ['-selfsign']));
  };
  const authority = 'basicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign';
  const host = 'extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost';
  for (const root of ['root', 'root-other']) certificate(root, null, authority);
  for (const [name, root] of [['middle', 'root'], ['middle-renewed', 'root'], ['middle-other', 'root-other']] as const) certificate(name, root, authority);
  certificate('leaf', 'middle', host);
  certificate('leaf-renewed', 'middle-renewed', host);
  certificate('leaf-other', 'middle-other', host);
  certificate('leaf-name', 'middle', 'subjectAltName=DNS:other.test');
  certificate('leaf-old', 'middle', host, '20250101000000Z', '20250102000000Z');

  mkdirSync(join(folder, 'downloads'));
  const program = join(folder, 'main.mjs');
  await build({ entryPoints: ['desktop/server-window.verify.entry.ts'], bundle: true, platform: 'node', format: 'esm', external: ['electron'], outfile: program, logLevel: 'error' });
  const screenless = process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu', '--ozone-platform=headless', '--ozone-override-screen-size=1920,1080'] : [];
  const { status, signal } = spawnSync(electron, [...screenless, '--use-fake-device-for-media-stream', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost', `--user-data-dir=${join(folder, 'profile')}`, program], {
    // Nothing of the person's own settings or library.
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: folder, USERPROFILE: folder, TMPDIR: folder, TEMP: folder, OCC_VERIFY_FOLDER: folder },
    stdio: ['ignore', 'inherit', 'inherit'], timeout: 120_000,
  });
  assert.equal(status, 0, `Electron ended with ${status ?? signal}`);
  console.log('server-window.verify: trust, isolation, downloads and lost servers in a real Electron passed');
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
