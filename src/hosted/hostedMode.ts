// Whether this page is the editor of a server ("occ serve --web-origin"), and for whom. The desktop app and
// the local editor have no HOSTED_META, so nothing in src/hosted does anything there.
import { HOSTED_META, type HostedPage } from '../../shared/hosted-editor';

let page: HostedPage | null | undefined;

function read(): HostedPage | null {
  const content = document.querySelector(`meta[name="${HOSTED_META}"]`)?.getAttribute('content');
  return content ? JSON.parse(content) as HostedPage : null;
}

/** The person this page was made for, or null outside a server. It cannot change without a new page. */
export function hostedPage(): HostedPage | null {
  // Not remembered: the server also loads this code, and a verify makes its page later.
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
  if (page === undefined) page = read();
  return page;
}
