// What the verifies of the web listener share: accounts in memory, a built editor, and a client that
// can send what a browser never would. Import test-library.ts first.
import { mkdirSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { TEST_ROOT } from '../headless/test-library.ts';
import type { Accounts, ProjectRole, WebUser } from './contract.ts';

export const ORIGIN = 'https://edit.example';

export class TestAccounts implements Accounts {
  readonly sessions = new Map<string, WebUser>();
  readonly roles = new Map<string, ProjectRole>();

  /** Returns the token of a session. */
  add(login: string, isAdmin = false, name = login): string {
    this.sessions.set(`token-${login}`, { id: `id-${login}`, login, name, isAdmin });
    return `token-${login}`;
  }
  sessionFor(token: string) {
    const user = this.sessions.get(token);
    return user ? { id: `session-${token}`, user } : null;
  }
  roleIn(user: WebUser, projectId: string) { return this.roles.get(`${user.id} ${projectId}`) ?? null; }
  projectsOf(user: WebUser) { return new Set([...this.roles.keys()].filter((key) => key.startsWith(`${user.id} `)).map((key) => key.split(' ')[1]!)); }
  peopleOf(projectId: string) { return [...this.roles.keys()].filter((key) => key.endsWith(` ${projectId}`)).map((key) => key.split(' ')[0]!); }
  grantCreated(userId: string, projectId: string) { this.roles.set(`${userId} ${projectId}`, 'owner'); }
  forgetProject(projectId: string) { for (const id of this.peopleOf(projectId)) this.roles.delete(`${id} ${projectId}`); }
  async checkPassword(user: WebUser, password: string) { return password === `password of ${user.login}` ? 'a'.repeat(64) : null; }
  userOfKey({ userId }: { readonly userId: string }) { return [...this.sessions.values()].find(({ id }) => id === userId) ?? null; }
  personOf(userId: string) { return this.userOfKey({ userId }); }
  close() {}
}

export const sessionToken = (req: IncomingMessage) => /(?:^|; )session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];

export const DIST = join(TEST_ROOT, 'dist');
mkdirSync(join(DIST, 'assets'), { recursive: true });
mkdirSync(join(DIST, 'media/uploads'), { recursive: true });
writeFileSync(join(DIST, 'index.html'), '<!doctype html><html><head><script src="/assets/index-abcd1234.js"></script></head></html>');
writeFileSync(join(DIST, 'assets/index-abcd1234.js'), 'export {};');
writeFileSync(join(DIST, 'media/uploads/old.png'), 'somebody uploaded this before the build');
writeFileSync(join(TEST_ROOT, 'outside.txt'), 'not for the web');

export interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
  readonly json: any;
}
export interface Call {
  readonly token?: string;
  readonly method?: string;
  /** Of these, null leaves one out that a browser would send. */
  readonly headers?: Record<string, string | null | undefined>;
  readonly body?: object | string | Buffer;
  /** Sends the body only then. */
  readonly after?: Promise<unknown>;
  /** Gets the answer once it begins, for one that does not end. */
  readonly onAnswer?: (res: IncomingMessage) => void;
}

/** A client for the listener at `port`. Sends the path as it is, and the headers of a page at ORIGIN. */
export function webClient(port: number) {
  return (path: string, { token, body, method = body ? 'POST' : 'GET', headers, after, onAnswer }: Call = {}): Promise<Answer> => (
    new Promise((resolve, reject) => {
      const all: Record<string, string | null | undefined> = {
        host: new URL(ORIGIN).host,
        'sec-fetch-site': 'same-origin',
        origin: method === 'GET' || method === 'HEAD' ? null : ORIGIN,
        cookie: token ? `session=${token}` : null,
        'content-type': body ? 'application/json' : null,
        ...headers,
      };
      const req = request({
        host: '127.0.0.1', port, path, method, agent: false,
        headers: Object.fromEntries(Object.entries(all).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      }, async (res) => {
        onAnswer?.(res);
        const chunks: Buffer[] = [];
        try {
          for await (const chunk of res) chunks.push(chunk as Buffer);
        } catch {
          // The server cut it.
        }
        const text = Buffer.concat(chunks).toString();
        let json: unknown;
        try { json = JSON.parse(text); } catch { /* Not every answer is JSON. */ }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
      req.once('error', reject);
      if (after) req.flushHeaders();
      void Promise.resolve(after).then(() => req.end(typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body));
    }));
}
