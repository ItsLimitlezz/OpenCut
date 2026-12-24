import { isIP } from 'node:net';

export interface ServerAddress {
  readonly origin: string;
  /** What to open first. */
  readonly url: string;
}

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;

/** What a person types or pastes. Null unless it leads to a server over https, or to this device. */
export function parseServerAddress(text: string): ServerAddress | null {
  const typed = text.trim();
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (!url || url.username || url.password) return null;
  const isHere = LOOPBACK.test(url.hostname);
  // Nothing on this device has a certificate, such as the end of an SSH tunnel.
  if (isHere && !typed.includes('://')) url.protocol = 'http:';
  if (url.protocol !== 'https:' && !(isHere && url.protocol === 'http:')) return null;
  // A number with a missing part is an address too, but of another computer.
  if (isIP(url.hostname) === 4 && !typed.includes(url.hostname)) return null;
  // The link that invites somebody has to be opened as it is. Everything else starts at the project list.
  return { origin: url.origin, url: url.pathname === '/invite' ? `${url.origin}/invite${url.hash}` : `${url.origin}/` };
}
