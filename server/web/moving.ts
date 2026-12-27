// What the web listener answers while the server moves its files and nobody can be recognised: how far it is, for the
// page of the administrator who began it, and to everybody else that it takes a moment.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { MOVE_PARAM, SERVER_STORAGE_PATH, type ServerMoveProgress } from '../../shared/hosted-editor.ts';
import { API_PREFIX } from '../headless/contract.ts';
import { layoutQuery } from './layout.ts';
import { LOGIN_PAGE_POLICY, movingPage } from './login-page.ts';
import { loginText } from './login-text.ts';

const RETRY_SECONDS = 5;

/** `id` is the name of the move. Only the page that began it knows it. */
export async function openMovingServer(port: number, id: string): Promise<{ update(doneBytes: number, totalBytes: number): void; close(): void }> {
  let moving: ServerMoveProgress['moving'] = { phase: 'copying', doneBytes: 0, totalBytes: 0 };
  const server = createServer((req, res) => {
    req.resume();
    const url = URL.parse(req.url ?? '', 'http://host');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Connection', 'close');
    if (req.method === 'GET' && url?.pathname === SERVER_STORAGE_PATH && url.searchParams.get(MOVE_PARAM) === id) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ moving } satisfies ServerMoveProgress));
    }
    if (req.method === 'GET' && req.headers.accept?.includes('text/html')) {
      res.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': LOGIN_PAGE_POLICY, 'Retry-After': RETRY_SECONDS, Refresh: RETRY_SECONDS,
      });
      return void res.end(movingPage({ text: loginText(req.headers['accept-language']), layout: layoutQuery(req) }));
    }
    const code = 'unavailable';
    const message = 'The server is moving its files. Try again shortly.';
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': RETRY_SECONDS });
    res.end(JSON.stringify(url?.pathname.startsWith(`${API_PREFIX}/`) ? { ok: false, error: { code, message } } : { error: message, code }));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    update(doneBytes, totalBytes) {
      moving = { phase: totalBytes && doneBytes >= totalBytes ? 'switching' : 'copying', doneBytes, totalBytes };
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
