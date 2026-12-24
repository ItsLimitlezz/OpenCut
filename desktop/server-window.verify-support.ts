// What the verifies of "Connect to a server" share: a real Electron, and certificates as Caddy makes them.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Undefined where there is no Electron or no openssl. OCC_ELECTRON names a binary outside of node_modules. */
export function electronBinary(): string | undefined {
  const installed = 'node_modules/electron';
  const names = join(installed, 'path.txt');
  const binary = process.env.OCC_ELECTRON ?? (existsSync(names) ? join(installed, 'dist', readFileSync(names, 'utf8').trim()) : '');
  return existsSync(binary) && spawnSync('openssl', ['version']).status === 0 ? binary : undefined;
}

/** For Electron: no screen, and nothing but this machine. */
export const ELECTRON_FLAGS: readonly string[] = [
  ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-gpu', '--ozone-platform=headless', '--ozone-override-screen-size=1920,1080'] : []),
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
];

export const AUTHORITY = 'basicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign';
export const THIS_HOST = 'extendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost';

/** Writes `name`.pem and `name`-key.pem, signed by `issuer` or by itself. */
export function certificate(folder: string, name: string, issuer: string | null, extensions: string, from = '20250101000000Z', to = '20990101000000Z'): void {
  writeFileSync(join(folder, `${name}.cnf`), `[req]\ndistinguished_name=dn\n[dn]\n[v3]\nauthorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n${extensions}\n`);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: folder, stdio: 'pipe' });
  openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}-key.pem`);
  // The names do not differ between two authorities, as with two servers that both run Caddy.
  openssl('req', '-new', '-key', `${name}-key.pem`, '-config', `${name}.cnf`, '-subj', `/CN=${name.split('-')[0]}`, '-out', `${name}.csr`);
  writeFileSync(join(folder, `${name}.db`), '');
  writeFileSync(join(folder, 'ca.cnf'), `[ca]\ndefault_ca=own\n[own]\ndatabase=${name}.db\nnew_certs_dir=.\nrand_serial=yes\ndefault_md=sha256\npolicy=any\n[any]\ncommonName=supplied\n`);
  openssl('ca', '-batch', '-notext', '-config', 'ca.cnf', '-extfile', `${name}.cnf`, '-extensions', 'v3', '-in', `${name}.csr`, '-out', `${name}.pem`,
    '-startdate', from, '-enddate', to, '-keyfile', `${issuer ?? name}-key.pem`, ...(issuer ? ['-cert', `${issuer}.pem`] : ['-selfsign']));
}
