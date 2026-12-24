// /login, /invite and /logout: the only addresses of the web editor that answer without a session.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from '../headless/contract.ts';
import { loopbackHost } from '../project-store-http-auth.ts';
import { type AccountStore, SESSION_MS } from './accounts.ts';
import { layoutQuery } from './layout.ts';
import { badInvitationPage, invitationPage, LOGIN_PAGE_POLICY, logInPage, logOutPage, problemPage, type Visit } from './login-page.ts';
import { loginText } from './login-text.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './passwords.ts';

const MAX_FORM_BYTES = 16 * 1024;
const WINDOW_MS = 15 * 60_000;
const FAILURES_PER_LOGIN = 10;
const FAILURES_PER_ADDRESS = 30;

export interface LoginOptions {
  readonly accounts: AccountStore;
  /** Where people open the editor, such as https://edit.example. */
  readonly origin: string;
}

/** Browsers only keep a __Host- cookie from https. It protects against cookies that another host of the same domain sets. */
const cookieName = (req: IncomingMessage) => (loopbackHost(req.headers.host) ? 'occ_session' : '__Host-occ_session');

export function sessionToken(req: IncomingMessage): string | undefined {
  const start = `${cookieName(req)}=`;
  return req.headers.cookie?.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(start))?.slice(start.length) || undefined;
}

function sessionCookie(req: IncomingMessage, { origin }: LoginOptions, token: string, maxAge: number): string {
  const secure = origin.startsWith('https:') ? ' Secure;' : '';
  return `${cookieName(req)}=${token}; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=${maxAge}`;
}

/** Oldest first, because the time of a key starts with its first failure. */
const failures = new Map<string, { count: number; readonly until: number }>();

/** Counts an attempt before its outcome is known, or many at the same moment would all pass. Returns how long to wait if there were too many. */
function countAttempt(limits: ReadonlyArray<readonly [key: string, limit: number]>): number {
  const now = Date.now();
  for (const [key, { until }] of failures) {
    if (until > now) break;
    failures.delete(key);
  }
  const wait = Math.max(0, ...limits.map(([key, limit]) => {
    const known = failures.get(key);
    return known && known.count >= limit ? known.until - now : 0;
  }));
  if (wait > 0) return wait;
  for (const [key] of limits) {
    const known = failures.get(key);
    if (known) known.count += 1;
    else failures.set(key, { count: 1, until: now + WINDOW_MS });
  }
  return 0;
}

function forgetAttempt(limits: ReadonlyArray<readonly [key: string, limit: number]>): void {
  for (const [key] of limits) {
    const known = failures.get(key);
    if (known) known.count -= 1;
  }
}

/** Only the proxy in front wrote the last entry; the ones before it are what the client claims. */
function addressOf(req: IncomingMessage): string {
  const address = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim() || req.socket.remoteAddress || '';
  // A home has a whole IPv6 network of 64 bits, and could take another address for every attempt.
  return address.includes('.') || !address.includes(':') ? address : address.split('::')[0]!.split(':').slice(0, 4).join(':');
}

/** Undefined when it is too large for a form of these pages. */
async function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) return undefined;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function answer(res: ServerResponse, status: number, page: string): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { Location: location });
  res.end();
}

interface Form {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly options: LoginOptions;
  readonly visit: Visit;
  readonly fields: URLSearchParams;
}

/** The token is always a new one, and whoever was logged in here before no longer is. */
function openEditor({ req, res, options, visit }: Form, token: string): void {
  const old = sessionToken(req);
  if (old) options.accounts.logOut(old);
  res.setHeader('Set-Cookie', sessionCookie(req, options, token, SESSION_MS / 1000));
  redirect(res, `/${visit.layout}`);
}

async function logIn(form: Form): Promise<void> {
  const { req, res, options, visit, fields } = form;
  const { text } = visit;
  const login = (fields.get('login') ?? '').trim().slice(0, 64);
  const limits = [[`login ${login.toLowerCase()}`, FAILURES_PER_LOGIN], [`address ${addressOf(req)}`, FAILURES_PER_ADDRESS]] as const;
  const wait = countAttempt(limits);
  if (wait > 0) {
    res.setHeader('Retry-After', Math.ceil(wait / 1000));
    return answer(res, 429, logInPage(visit, { login, error: text.tooMany.replace('{0}', String(Math.ceil(wait / 60_000))) }));
  }
  let token: string | null;
  try {
    token = await options.accounts.logIn(login, fields.get('password') ?? '');
  } catch (error) {
    forgetAttempt(limits); // Nobody looked at the password.
    throw error;
  }
  if (token === null) return answer(res, 401, logInPage(visit, { login, error: text.wrong }));
  forgetAttempt(limits);
  openEditor(form, token);
}

async function acceptInvitation(form: Form): Promise<void> {
  const { res, options: { accounts }, visit, fields } = form;
  const code = fields.get('code') ?? '';
  const password = fields.get('password') ?? '';
  const user = accounts.invitedUser(code);
  if (!user) return answer(res, 410, badInvitationPage(visit));
  if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return answer(res, 400, invitationPage(visit, { login: user.login, code, error: visit.text.passwordLength }));
  }
  const token = await accounts.acceptInvitation(code, password);
  if (token === null) return answer(res, 410, badInvitationPage(visit));
  openEditor(form, token);
}

async function logOut({ req, res, options, visit }: Form): Promise<void> {
  const token = sessionToken(req);
  if (token) options.accounts.logOut(token);
  res.setHeader('Set-Cookie', sessionCookie(req, options, '', 0));
  redirect(res, `/login${visit.layout}`);
}

const PAGES: Readonly<Record<string, { readonly show: (visit: Visit) => string; readonly submit: (form: Form) => Promise<void> }>> = {
  '/login': { show: logInPage, submit: logIn },
  '/invite': { show: invitationPage, submit: acceptInvitation },
  '/logout': { show: logOutPage, submit: logOut },
};

/** Another site can send a form here with somebody's cookie, but not with this origin. */
function isFromHere({ headers }: IncomingMessage, { origin }: LoginOptions): boolean {
  const site = headers['sec-fetch-site'];
  return headers.origin === origin && (site === undefined || site === 'same-origin');
}

/** True when the request was for one of these pages and has its answer. */
export async function handleLogin(req: IncomingMessage, res: ServerResponse, options: LoginOptions): Promise<boolean> {
  const path = (req.url ?? '').split('?')[0]!;
  const page = Object.hasOwn(PAGES, path) ? PAGES[path] : undefined;
  if (!page) return false;
  const text = loginText(req.headers['accept-language']);
  const visit: Visit = { text, layout: layoutQuery(req) };
  for (const [name, value] of Object.entries({
    'Content-Security-Policy': LOGIN_PAGE_POLICY,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    // With no-referrer, browsers would send "Origin: null" with the forms.
    'Referrer-Policy': 'same-origin',
    Vary: 'Accept-Language',
  })) res.setHeader(name, value);
  if (req.method === 'GET' || req.method === 'HEAD') {
    const token = sessionToken(req);
    if (path === '/login' && token && options.accounts.sessionFor(token)) redirect(res, `/${visit.layout}`);
    else answer(res, 200, page.show(visit));
    return true;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, HEAD, POST');
    answer(res, 405, problemPage(visit, text.notFromHere));
    return true;
  }
  if (!isFromHere(req, options)) {
    req.resume();
    answer(res, 403, problemPage(visit, text.notFromHere));
    return true;
  }
  const fields = await readForm(req);
  if (!fields) {
    res.setHeader('Connection', 'close');
    answer(res, 413, problemPage(visit, text.passwordLength));
    return true;
  }
  try {
    await page.submit({ req, res, options, visit, fields });
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'unavailable') throw error;
    res.setHeader('Retry-After', 60);
    answer(res, 503, problemPage(visit, text.busy));
  }
  return true;
}
