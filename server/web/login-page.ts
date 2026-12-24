// The pages before the editor: log in, choose a password, log out. Each is one document without any
// other file, because everything else on this address needs a session.
import { createHash } from 'node:crypto';
import { SERVER_WINDOW } from '../../shared/server-connection.ts';
import type { LoginText } from './login-text.ts';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './passwords.ts';

/** Colours of the default skin in src/skins.ts. The button is a little darker, so that its text is readable for everybody. */
const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; min-height: 100dvh; display: grid; place-items: center; padding: 24px 16px;
  background: #101010; color: #e2e2e2; font: 16px/1.5 Geist, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { width: 100%; max-width: 400px; padding: 28px 24px; background: #181818; border: 1px solid #363636; border-radius: 12px; }
header { display: flex; align-items: center; gap: 10px; color: #b0b0b0; font-weight: 600; }
h1 { margin: 20px 0; font-size: 24px; line-height: 1.25; color: #fff; }
label { display: block; margin: 16px 0 6px; font-weight: 500; }
input:not([type=checkbox]) { width: 100%; min-height: 48px; padding: 0 14px; font: inherit; color: #fff;
  background: #101010; border: 1px solid #757575; border-radius: 8px; }
input[readonly] { color: #b0b0b0; border-color: #363636; }
.check { display: flex; align-items: center; gap: 10px; min-height: 48px; margin: 4px 0 8px; font-weight: 400; }
.check input { width: 22px; height: 22px; margin: 0; accent-color: #dc7036; }
button { width: 100%; min-height: 48px; font: inherit; font-weight: 600; color: #fff; background: #b9541f; border: 0; border-radius: 8px; cursor: pointer; }
button:hover { background: #a84b1a; }
#leave { margin-top: 8px; background: #363636; }
a { display: flex; align-items: center; justify-content: center; min-height: 48px; margin-top: 8px; color: #e2e2e2; }
:focus-visible { outline: 3px solid #dc7036; outline-offset: 2px; }
.note { margin: 6px 0 0; color: #b0b0b0; font-size: 14px; }
form + .note { margin-top: 16px; }
.error { margin: 0 0 16px; padding: 12px 14px; color: #fff; background: #47201b; border: 1px solid #e06c60; border-radius: 8px; }
[hidden] { display: none; }`;

/**
 * The code of an invitation stands behind the # of its link, which browsers do not send, so that it is in no log of a proxy.
 * The login in front of it only shows the person, and their password manager, what to write next time.
 */
const SCRIPT = `
const at = (id) => document.getElementById(id);
at('show')?.addEventListener('change', (event) => { at('password').type = event.target.checked ? 'text' : 'password'; });
at('leave').hidden = !navigator.userAgent.includes('${SERVER_WINDOW}');
at('leave').addEventListener('click', () => window.close());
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
}`;

const hashOf = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
export const LOGIN_PAGE_POLICY = [
  "default-src 'none'", 'img-src data:', `style-src ${hashOf(STYLE)}`, `script-src ${hashOf(SCRIPT)}`,
  "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

const LOGO = '<svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 13.5a4 4 0 0 1-4 4H9.8l-4.2 3.4c-.7.57-1.6.06-1.6-.83V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" fill="#dc7036"/><path d="M11 7.9v4.7c0 .7.76 1.13 1.36.78l4.05-2.35c.6-.35.6-1.21 0-1.56L12.36 7.1c-.6-.34-1.36.09-1.36.8Z" fill="#fff"/></svg>';

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escaped = (text: string) => text.replace(/[&<>"']/g, (character) => ESCAPES[character]!);
const alert = (error?: string) => (error === undefined ? '' : `<p class="error" id="error" role="alert">${escaped(error)}</p>`);

function page(text: LoginText, title: string, content: string): string {
  return `<!doctype html>
<html lang="${text.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link rel="icon" href="data:,">
<title>${title} · OpenChatCut</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>${LOGO}OpenChatCut</header>
<h1>${title}</h1>
<noscript><p class="error">${text.needsScript}</p></noscript>
${content}
<button type="button" id="leave" hidden>${text.toApp}</button>
</main>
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

export function logInPage(text: LoginText, { login = '', error }: { readonly login?: string; readonly error?: string } = {}): string {
  const focus = (isWanted: boolean) => (isWanted ? ' autofocus' : '');
  return page(text, text.logInTitle, `${alert(error)}
<form method="post" action="/login">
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
  text: LoginText, { login = '', code = '', error }: { readonly login?: string; readonly code?: string; readonly error?: string } = {},
): string {
  return page(text, text.inviteTitle, `${alert(error)}
<form id="invite" method="post" action="/invite" hidden>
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
<a href="/login">${text.toLogIn}</a>`);
}

export function badInvitationPage(text: LoginText): string {
  return page(text, text.inviteTitle, `${alert(text.badLink)}<a href="/login">${text.toLogIn}</a>`);
}

export function logOutPage(text: LoginText): string {
  return page(text, text.logOutTitle, `<p>${text.logOutQuestion}</p>
<form method="post" action="/logout"><button>${text.logOut}</button></form>
<a href="/">${text.back}</a>`);
}

export function problemPage(text: LoginText, error: string): string {
  return page(text, text.logInTitle, `${alert(error)}<a href="/login">${text.logIn}</a>`);
}
