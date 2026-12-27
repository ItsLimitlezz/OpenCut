// The pages before the editor: log in, choose a password, log out. Each is one document without any
// other file, because everything else on this address needs a session.
import { createHash } from 'node:crypto';
import { APP_NAME } from '../../shared/brand.ts';
import { SERVER_WINDOW } from '../../shared/server-connection.ts';
import type { LayoutQuery } from './layout.ts';
import { keyboard, PAD_SCRIPT, PAD_STYLE } from './login-pad.ts';
import type { LoginText } from './login-text.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './passwords.ts';

/** Colours of the default skin in src/skins.ts. */
const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 1.5rem 1rem;
  background: #0b0c0e; color: #f4f5f6; font: 1rem/1.5 "Hanken Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { width: 100%; max-width: 25rem; padding: 1.75rem 1.5rem; background: #141619; border: 1px solid #262a2f; border-radius: .625rem; }
header { display: flex; align-items: center; gap: .75rem; color: #f4f5f6; font-weight: 600; }
svg { width: 3.25rem; height: 1.27rem; }
h1 { margin: 1.25rem 0; font-size: 1.5rem; line-height: 1.25; color: #fff; }
label { display: block; margin: 1rem 0 .375rem; font-weight: 500; }
input:not([type=checkbox]) { width: 100%; min-height: 3rem; padding: 0 .875rem; font: inherit; color: #fff;
  background: #0b0c0e; border: 1px solid #666e77; border-radius: .375rem; }
input[readonly] { color: #949ba3; border-color: #262a2f; }
.check { display: flex; align-items: center; gap: .625rem; min-height: 3rem; margin: .25rem 0 .5rem; font-weight: 400; }
.check input { width: 1.375rem; height: 1.375rem; margin: 0; accent-color: #39e7ff; }
button { width: 100%; min-height: 3rem; font: inherit; font-weight: 600; color: #0b0c0e; background: #39e7ff; border: 0; border-radius: .375rem; cursor: pointer; }
button:hover { background: #33cde3; }
#leave { margin-top: 1.25rem; color: #f4f5f6; background: #1c1f23; }
a { display: flex; align-items: center; justify-content: center; min-height: 3rem; margin-top: .5rem; color: #39e7ff; }
:focus-visible { outline: .1875rem solid #39e7ff; outline-offset: .125rem; }
.note { margin: .375rem 0 0; color: #949ba3; font-size: .875rem; }
form + .note { margin-top: 1rem; }
.error { margin: 0 0 1rem; padding: .75rem .875rem; color: #fff; background: #47201b; border: 1px solid #ff7a70; border-radius: .375rem; }
[hidden] { display: none !important; }${PAD_STYLE}`;

/**
 * The code of an invitation stands behind the # of its link, which browsers do not send, so that it is in no log of a proxy.
 * The login in front of it only shows the person, and their password manager, what to write next time.
 */
const SCRIPT = `
const at = (id) => document.getElementById(id);
at('show')?.addEventListener('change', (event) => { at('password').type = event.target.checked ? 'text' : 'password'; });
at('leave').hidden = !navigator.userAgent.includes('${SERVER_WINDOW}');
at('leave').addEventListener('click', () => window.close());
// The address of a project, as in a QR code, is behind the # and would be lost here.
const form = document.querySelector('form[action^="/login"]');
if (form && /^#\\/editor\\/[\\w-]+$/.test(location.hash)) form.action += location.hash;
if (at('invite')) {
  const read = () => {
    const [, login, code] = /^#(.+)\\.([\\w-]+)$/.exec(location.hash) ?? [];
    if (code) { at('code').value = code; at('login').value = login; }
    at('invite').hidden = !at('code').value;
    at('missing').hidden = !at('invite').hidden;
    at('password').focus();
  };
  addEventListener('hashchange', read);
  read();
}
${PAD_SCRIPT}`;

const hashOf = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
export const LOGIN_PAGE_POLICY = [
  "default-src 'none'", 'img-src data:', `style-src ${hashOf(STYLE)}`, `script-src ${hashOf(SCRIPT)}`,
  "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

/** The wordmark of the brand, white because the page is dark. */
const LOGO = '<svg viewBox="0 0 840 328" fill="#fff" role="img" aria-label="CTD"><path d="M280.99-.17l-8.61,72.55c-31.97,0-51.65-1.23-84.85,1.23-60.34,4.47-102.01,38.28-102.01,93.86,0,52.63,37.4,86.58,91.98,88.05,21.87.59,105.65,1.11,140.37,1.32l-8.61,71.32h-143.88C68.49,328.17.43,266.83.43,171.41S77.34-.17,177.69-.17h103.3Z"/><path d="M460.01,72.26l-31.97,255.78h-82.64l31.48-255.78h-69.85L315.89-.04h222.82l-8.85,72.31h-69.85Z"/><path d="M573.96-.04h92.97c46.24,0,95.92,7.87,131.33,40.83,28.04,26.07,41.32,62.96,41.32,110.67,0,71.32-26.07,110.18-55.09,134.28-49.68,40.83-109.2,42.3-142.65,42.3h-108.21L573.96-.04ZM648.23,72.26l-22.63,183.47h25.09c42.79,0,65.42-17.22,73.78-25.09,18.2-16.72,29.51-44.27,29.51-75.26,0-29.02-9.35-51.16-23.61-64.44-17.71-16.23-41.32-18.69-59.52-18.69h-22.63Z"/></svg>';

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escaped = (text: string) => text.replace(/[&<>"']/g, (character) => ESCAPES[character]!);
const alert = (error?: string) => (error === undefined ? '' : `<p class="error" id="error" role="alert">${escaped(error)}</p>`);

export interface Visit {
  readonly text: LoginText;
  /** Stays in every link and form, up to the editor. */
  readonly layout: LayoutQuery;
}

function page({ text, layout }: Visit, title: string, content: string): string {
  return `<!doctype html>
<html lang="${text.lang}"${layout && ` data-ui="${layout.slice('?ui='.length)}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>${title} · ${APP_NAME}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>${LOGO}${APP_NAME.replace('CTD ', '')}</header>
<h1>${title}</h1>
<noscript><p class="error">${text.needsScript}</p></noscript>
${content}
<button type="button" id="leave" hidden>${text.toApp}</button>
</main>
${content.includes('type="password"') ? keyboard(text.lang, escaped) : ''}
<script>${SCRIPT}</script>
</body>
</html>
`;
}

const showPassword = (text: LoginText) => (
  `<label class="check"><input type="checkbox" id="show">${text.showPassword}</label>`
);
/** What a keyboard on a touch screen would otherwise "correct". */
const AS_TYPED = 'autocapitalize="none" autocorrect="off" spellcheck="false"';

export function logInPage(visit: Visit, { login = '', error }: { readonly login?: string; readonly error?: string } = {}): string {
  const { text } = visit;
  const focus = (isWanted: boolean) => (isWanted ? ' autofocus' : '');
  return page(visit, text.logInTitle, `${alert(error)}
<form method="post" action="/login${visit.layout}">
<label for="login">${text.login}</label>
<input id="login" name="login" value="${escaped(login)}" autocomplete="username" ${AS_TYPED} required${focus(!login)}>
<label for="password">${text.password}</label>
<input id="password" name="password" type="password" autocomplete="current-password" ${AS_TYPED} required${focus(login !== '')}${error === undefined ? '' : ' aria-describedby="error"'}>
${showPassword(text)}
<button>${text.logIn}</button>
</form>
<p class="note">${text.lostPassword}</p>`);
}

/** Without a code, the script takes it from the address. */
export function invitationPage(
  visit: Visit, { login = '', code = '', error }: { readonly login?: string; readonly code?: string; readonly error?: string } = {},
): string {
  const { text } = visit;
  return page(visit, text.inviteTitle, `${alert(error)}
<form id="invite" method="post" action="/invite${visit.layout}" hidden>
<input type="hidden" id="code" name="code" value="${escaped(code)}">
<label for="login">${text.login}</label>
<input id="login" value="${escaped(login)}" autocomplete="username" readonly>
<label for="password">${text.password}</label>
<input id="password" name="password" type="password" autocomplete="new-password" ${AS_TYPED} required minlength="${MIN_PASSWORD_LENGTH}" maxlength="${MAX_PASSWORD_LENGTH}" aria-describedby="rule">
<p class="note" id="rule">${text.passwordRule}</p>
${showPassword(text)}
<button>${text.save}</button>
</form>
<p class="error" id="missing" hidden>${text.badLink}</p>
<a href="/login${visit.layout}">${text.toLogIn}</a>`);
}

export function badInvitationPage(visit: Visit): string {
  const { text } = visit;
  return page(visit, text.inviteTitle, `${alert(text.badLink)}<a href="/login${visit.layout}">${text.toLogIn}</a>`);
}

export function logOutPage(visit: Visit): string {
  const { text } = visit;
  return page(visit, text.logOutTitle, `<p>${text.logOutQuestion}</p>
<form method="post" action="/logout${visit.layout}"><button>${text.logOut}</button></form>
<a href="/${visit.layout}">${text.back}</a>`);
}

export function problemPage(visit: Visit, error: string): string {
  const { text } = visit;
  return page(visit, text.logInTitle, `${alert(error)}<a href="/login${visit.layout}">${text.logIn}</a>`);
}

export const movingPage = (visit: Visit): string => page(visit, visit.text.movingTitle, `<p>${visit.text.moving}</p>`);
