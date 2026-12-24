// Servers at home make their own certificates. The person accepts one of them after comparing it, and only for
// that server. Caddy replaces the certificate of the server every few hours and the one above it every week,
// so what is remembered is the root above both, which lives for years.
import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname } from 'node:path';

/** From the certificate of the server up to the last one known. Every step is proven by a signature, not by names. */
function pathOf([first, ...others]: readonly X509Certificate[]): X509Certificate[] {
  const path = [first!];
  for (;;) {
    const last = path.at(-1)!;
    const issuer = others.find((other) => !path.includes(other) && other.ca && last.checkIssued(other) && last.verify(other.publicKey));
    if (!issuer) return path;
    path.push(issuer);
  }
}

/**
 * The top of a chain that starts with the certificate of the server. Null when there is something wrong with it that
 * nobody may accept: it is for another host, or a part of it has expired.
 */
export function rootOf(chain: readonly X509Certificate[], host: string, now = Date.now()): X509Certificate | null {
  const path = pathOf(chain);
  const [server] = path;
  const isForHost = isIP(host) ? server!.checkIP(host) : server!.checkHost(host, { subject: 'never' });
  return isForHost && path.every(({ validFrom, validTo }) => Date.parse(validFrom) <= now && now <= Date.parse(validTo))
    ? path.at(-1)! : null;
}

export class TrustedServers {
  private readonly file: string;
  private readonly certificates: Map<string, X509Certificate>;

  constructor(file: string) {
    this.file = file;
    this.certificates = new Map(this.read());
  }

  private read(): [string, X509Certificate][] {
    try {
      const stored = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>;
      return Object.entries(stored).map(([origin, pem]) => [origin, new X509Certificate(pem)]);
    } catch (error) {
      // Without it, the person is only asked again.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[desktop] cannot read the trusted servers:', error);
      return [];
    }
  }

  has(origin: string): boolean {
    return this.certificates.has(origin);
  }

  /** Whether a chain that this server shows leads to the certificate that was accepted for it. */
  accepts(origin: string, chain: readonly X509Certificate[], host: string): boolean {
    const trusted = this.certificates.get(origin);
    return !!trusted && rootOf([...chain, trusted], host)?.fingerprint256 === trusted.fingerprint256;
  }

  trust(origin: string, certificate: X509Certificate): void {
    this.certificates.set(origin, certificate);
    mkdirSync(dirname(this.file), { recursive: true });
    const stored = Object.fromEntries([...this.certificates].map(([key, value]) => [key, value.toString()]));
    writeFileSync(`${this.file}.tmp`, JSON.stringify(stored), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}
