// The pages before the editor over real HTTP: who gets in, what a wrong password costs, what other sites
// can send, and what the pages contain.
import '../headless/test-library.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mock } from 'node:test';
import { openAccounts } from './accounts.ts';
import { handleLogin, sessionToken } from './login.ts';
import { loginText } from './login-text.ts';

const ORIGIN = 'https://edit.example';
const PASSWORD = 'correct horse battery';
const accounts = openAccounts();
let origin = ORIGIN;
let used = accounts;
const server = createServer((req, res) => {
  void handleLogin(req, res, { accounts: used, origin }).then((isAnswered) => {
    if (!isAnswered) res.writeHead(404).end(sessionToken(req) ?? '');
  });
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;

interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}
interface Sent {
  readonly method?: string;
  readonly form?: Record<string, string>;
  readonly headers?: Record<string, string>;
}
/** fetch() would not let the test choose Host, Origin and Cookie. */
async function ask(path: string, { form, method = form ? 'POST' : 'GET', headers = {} }: Sent = {}): Promise<Answer> {
  const sent = request({
    host: '127.0.0.1', port, path, method,
    headers: { Host: 'edit.example', ...(method === 'POST' ? { Origin: origin, 'Sec-Fetch-Site': 'same-origin' } : {}), ...headers },
  });
  sent.end(form && new URLSearchParams(form).toString());
  const [res] = await once(sent, 'response');
  let text = '';
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode, headers: res.headers, text };
}
const cookieOf = ({ headers }: Answer) => headers['set-cookie']![0]!.split(';')[0]!;
const logIn = (login: string, password: string, headers?: Record<string, string>) => ask('/login', { form: { login, password }, headers });

// ── The pages ──
for (const path of ['/login', '/invite', '/logout']) {
  const { status, headers, text } = await ask(path);
  assert.equal(status, 200);
  const policy = String(headers['content-security-policy']);
  assert.match(policy, /^default-src 'none';/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /unsafe|\*|https?:/);
  // The browser runs and applies exactly what is on the page, and nothing on it comes from elsewhere.
  for (const tag of ['style', 'script']) {
    const [, content = ''] = new RegExp(`<${tag}>([^]*?)</${tag}>`).exec(text) ?? [];
    assert(policy.includes(`${tag}-src 'sha256-${createHash('sha256').update(content).digest('base64')}'`), `${path} ${tag}`);
  }
  assert.doesNotMatch(text, /\ssrc=|url\(|href="(?!\/|data:,")| style=| on\w+=/);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['referrer-policy'], 'same-origin');
  for (const [, id] of text.matchAll(/<label for="(\w+)"/g)) assert(text.includes(`id="${id}"`));
  assert.equal((await ask(path, { method: 'HEAD' })).text, '');
}
assert.equal((await ask('/')).status, 404, 'everything else is for the gate');
assert.equal((await ask('/login/x')).status, 404);
assert.equal((await ask('/login', { method: 'DELETE' })).status, 405);
assert.match((await ask('/login', { headers: { 'Accept-Language': 'it-IT,it;q=0.9,en;q=0.8' } })).text, /<html lang="it">[^]*Accedi/);
assert.equal(loginText('de-DE,it').lang, 'en');

// ── The layout ──
// It stays on the way through the pages, and is never more than one of two words.
{
  const wanted = '?ui=handheld';
  const { text } = await ask(`/login${wanted}`);
  assert.match(text, /<html lang="en" data-ui="handheld">/);
  assert(text.includes('action="/login?ui=handheld"'));
  assert((await ask(`/invite${wanted}`)).text.includes('href="/login?ui=handheld"'));
  // The editor opens the login without it.
  assert((await ask('/login', { headers: { Referer: `${ORIGIN}/${wanted}` } })).text.includes('action="/login?ui=handheld"'));
  assert.equal((await ask('/logout', { method: 'POST', headers: { Referer: `${ORIGIN}/${wanted}#/editor/1` } })).headers.location, '/login?ui=handheld');
  for (const query of ['?ui=//evil.example', '?ui=handheld%0d%0aX:1', '?ui=%22%3E%3Cscript%3E', '?next=//evil.example', '?ui=', '?x=ui=handheld']) {
    assert.equal((await ask(`/logout${query}`, { method: 'POST' })).headers.location, '/login', query);
    assert.equal((await ask(`/login${query}`)).text, (await ask('/login')).text, query);
  }
  // The keyboard for a controller begins with the letters of the reader.
  assert.match((await ask('/login', { headers: { 'Accept-Language': 'ru' } })).text, /aria-label="Экранная клавиатура" hidden>\n<div>[^]*?>й</);
  assert.doesNotMatch((await ask('/logout')).text, /<div id="osk"/);
}

// ── An invitation ──
const { code, user } = accounts.addUser({ login: 'ana', name: '<b>Ana</b>', isAdmin: true });
{
  const short = await ask('/invite', { form: { code, password: 'short' } });
  assert.equal(short.status, 400);
  assert(short.text.includes(`value="${code}"`) && short.text.includes('value="ana"'), 'the person can go on at once');
  assert.match(short.text, /role="alert"/);
  const done = await ask('/invite', { form: { code, password: PASSWORD } });
  assert.deepEqual([done.status, done.headers.location], [303, '/']);
  assert.match(done.headers['set-cookie']![0]!, /^__Host-occ_session=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000$/);
  assert.equal((await ask('/', { headers: { Cookie: `a=b; ${cookieOf(done)}; c=d` } })).text, cookieOf(done).split('=')[1]);
  assert.equal((await ask('/', { headers: { Cookie: cookieOf(done).replace('__Host-', '') } })).text, '', 'another host of the domain could have set that one');
  for (const old of [code, 'x', '']) {
    const again = await ask('/invite', { form: { code: old, password: PASSWORD } });
    assert.deepEqual([again.status, again.headers['set-cookie']], [410, undefined]);
  }
}

// ── Logging in and out ──
const first = await logIn(' ANA ', PASSWORD);
assert.deepEqual([first.status, first.headers.location], [303, '/']);
const cookie = cookieOf(first);
const tokenOf = (text: string) => text.split('=')[1]!;
assert.deepEqual(accounts.sessionFor(tokenOf(cookie))?.user, user);
assert.equal((await ask('/login', { headers: { Cookie: cookie } })).headers.location, '/', 'no form for somebody who is in');
assert.equal((await ask('/login?ui=desktop', { headers: { Cookie: cookie } })).headers.location, '/?ui=desktop');
const next = await logIn('ana', PASSWORD, { Cookie: cookie });
assert.notEqual(cookieOf(next), cookie);
assert.equal(accounts.sessionFor(tokenOf(cookie)), null, 'one browser has one session');
const out = await ask('/logout', { method: 'POST', headers: { Cookie: cookieOf(next) } });
assert.equal(out.headers.location, '/login');
assert.match(out.headers['set-cookie']![0]!, /^__Host-occ_session=; .*Max-Age=0$/);
assert.equal(accounts.sessionFor(tokenOf(cookieOf(next))), null);

// ── What other sites can send ──
const session = cookieOf(await logIn('ana', PASSWORD));
const elsewhere: ReadonlyArray<Record<string, string>> = [
  { Origin: 'https://evil.example' }, { Origin: 'null' }, { Origin: `${ORIGIN}.evil.example` }, { Origin: 'http://edit.example' }, { 'Sec-Fetch-Site': 'same-site' },
];
for (const headers of elsewhere) {
  assert.equal((await logIn('ana', PASSWORD, headers)).status, 403, JSON.stringify(headers));
  assert.equal((await ask('/logout', { method: 'POST', headers: { ...headers, Cookie: session } })).status, 403);
}
assert(accounts.sessionFor(tokenOf(session)), 'nobody was logged out');
assert.equal((await ask('/login', { form: { login: 'ana', password: 'x'.repeat(20_000) } })).status, 413);

// ── Guessing ──
{
  const wrong = await logIn('"><script>', 'wrong');
  assert.equal(wrong.status, 401);
  assert(wrong.text.includes('value="&quot;&gt;&lt;script&gt;"'));
  const unknown = await logIn('nobody', 'wrong');
  assert.equal(unknown.text.replace('nobody', 'ana'), (await logIn('ana', 'wrong')).text, 'the answer does not tell which logins exist');

  // All at once, with addresses that the client made up. The one that counts is what the proxy added.
  const from = (address: string) => ({ 'X-Forwarded-For': `1.2.3.4, ${address}` });
  const guesses = await Promise.all(Array.from({ length: 14 }, (_, index) => logIn('ana', `guess ${index}`, from(`10.0.0.${index}`))));
  assert.equal(guesses.filter(({ status }) => status === 401).length, 9, 'with the one above, ten per login');
  const locked = await logIn('ana', PASSWORD, from('10.0.0.99'));
  assert.equal(locked.status, 429);
  assert(Number(locked.headers['retry-after']) > 800);
  assert.match(locked.text, /in 15 minutes/);
  assert(accounts.sessionFor(tokenOf(session)), 'whoever is in stays in');

  await accounts.acceptInvitation(accounts.addUser({ login: 'ben', isAdmin: false }).code, PASSWORD);
  // From here on without the work of a real check: anybody but Ben is wrong.
  const token = accounts.acceptInvitation(accounts.resetPassword('ben').code, PASSWORD);
  used = { ...accounts, logIn: (login) => (login === 'ben' ? token : Promise.resolve(null)) };
  for (const [address, other] of [['10.9.9.9', '10.9.9.8'], ['2001:db8:1:2::1', '2001:db8:1:3::1']] as const) {
    for (let start = 0; start < 30; start += 10) {
      const statuses = await Promise.all(Array.from({ length: 10 }, (_, index) => (
        logIn(`${address}-${start + index}`, 'wrong', { 'X-Forwarded-For': `10.1.${start}.${index}, ${address}` })
      )));
      assert(statuses.every(({ status }) => status === 401));
    }
    const sameHome = address.replace(/::1$/, ':aaaa::5');
    assert.equal((await logIn('ben', PASSWORD, { 'X-Forwarded-For': sameHome })).status, 429, `30 per address: ${sameHome}`);
    for (let count = 0; count < 12; count += 1) {
      const answer = await logIn('ben', PASSWORD, { 'X-Forwarded-For': other });
      assert.equal(answer.status, 303, 'logging in is no failure');
    }
  }
  used = accounts;
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 15 * 60_000 + 1000 });
  assert.equal((await logIn('ana', PASSWORD)).status, 303, 'after a while it works again');
  mock.timers.reset();
}

// ── On this machine without a certificate ──
origin = `http://localhost:${port}`;
const local = await logIn('ben', PASSWORD, { Host: `localhost:${port}` });
assert.match(local.headers['set-cookie']![0]!, /^occ_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax;/);
assert.equal((await ask('/', { headers: { Host: `localhost:${port}`, Cookie: cookieOf(local) } })).text, tokenOf(cookieOf(local)));

server.close();
accounts.close();
console.log('login.verify: ok');
