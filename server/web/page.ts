// Delivers the built editor. The page is told who is logged in before it touches the browser's storage.
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { sendFile } from '../../desktop/static-files.ts';
import { HOSTED_META, type HostedPage } from '../../shared/hosted-editor.ts';
import type { WebUser } from './contract.ts';

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };

function withUser(html: string, { id, login, name, isAdmin }: WebUser): string {
  const content = JSON.stringify({ user: { id, login, name, isAdmin } } satisfies HostedPage);
  const meta = `<meta name="${HOSTED_META}" content="${content.replace(/[&"<>]/g, (sign) => ESCAPES[sign]!)}">`;
  // Before every script. A function, because a name may contain `$&`.
  return html.replace('<head>', () => `<head>${meta}`);
}

/** The path of a file in the build. Undefined for what cannot be one. */
function assetPath(pathname: string): string | undefined {
  try {
    const path = decodeURIComponent(pathname);
    // What people upload is not part of the build, even if an old build has a copy.
    return path.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path) || path.startsWith('/media/') ? undefined : path;
  } catch {
    return undefined;
  }
}

/** False if the build has nothing at this path. */
export async function sendEditorFile(req: IncomingMessage, res: ServerResponse, distDir: string, pathname: string, user: WebUser): Promise<boolean> {
  const path = assetPath(pathname);
  if (!path || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  if (path === '/' || path === '/index.html') {
    const html = Buffer.from(withUser(await readFile(join(distDir, 'index.html'), 'utf8'), user));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, 'Cache-Control': 'private, no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : html);
    return true;
  }
  // The names of the built scripts change with their content.
  res.setHeader('Cache-Control', /^\/assets\/[^/]+-[\w-]{8}\.\w+$/.test(path) ? 'private, max-age=31536000, immutable' : 'private, max-age=86400');
  return sendFile(req, res, join(distDir, path));
}
