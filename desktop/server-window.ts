// "Connect to a server": the web editor of somebody's own server, in a window of the app. To the app it is a
// stranger. It has no preload script, so window.openChatCutDesktop and every IPC channel do not exist for it,
// and its cookies and storage are apart from those of the app and of other servers.
import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, parse } from 'node:path';
import {
  app, BrowserWindow, ipcMain, Notification, screen, session, type Certificate, type DownloadItem, type Session,
} from 'electron';
import {
  SERVER_CHANNELS, SERVER_WINDOW, type LostServer, type ServerAnswer,
} from '../shared/server-connection.ts';
import { dialogTitle } from './dialog-title.ts';
import { handheldPageUrl } from './handheld-launch.ts';
import { installDesktopPageGuards } from './page-guards.ts';
import { parseServerAddress, type ServerAddress } from './server-address.ts';
import { rootOf, TrustedServers } from './server-trust.ts';
import { focusExistingWindow } from './single-instance.ts';
import { installTextContextMenu } from './text-context-menu.ts';
import { APP_NAME } from '../shared/brand.ts';
import { trustedDesktopHandler } from './trusted-ipc.ts';
import { installResponsiveWindowScale, isHandheldWindow, resolveInitialDesktopWindowBounds, setHandheldWindow } from './window-scale.ts';

const ANSWER_MS = 15_000;
/** Enough for the page to finish writing its unsaved changes into its own storage. */
const LAST_WRITE_MS = 1_000;
/** Where docker/Caddyfile offers the certificate that its own ones lead to. The connection itself shows only those below it. */
const ROOT_PATH = '/openchatcut.crt';
/** Answers to Chromium when it asks about a certificate. */
const ACCEPT = 0;
const LIKE_CHROMIUM = -3;

/** The windows that are open, by the origin of their server. */
const windows = new Map<string, BrowserWindow>();
const refused = new Set<string>();

/** The proxy is there, and the server behind it is not. Its answer is an empty page. */
const isDown = (status: number): boolean => status === 502 || status === 504;

const hostOf = (origin: string): string => new URL(origin).hostname.replace(/^\[|\]$/g, '');

const isUnknown = (origin: string, hostname: string, result: string): boolean => (
  result === 'net::ERR_CERT_AUTHORITY_INVALID' && hostname.replace(/^\[|\]$/g, '') === hostOf(origin));

function chainOf(certificate: Certificate | undefined): X509Certificate[] {
  const chain: X509Certificate[] = [];
  for (let next = certificate; next && chain.length < 10; next = next.issuerCert) chain.push(new X509Certificate(next.data));
  return chain;
}

/**
 * The session of a server. The certificate that it accepts for this host is checked again for every connection.
 * `refused` collects the servers whose certificate it turned down, because Chromium goes on doing that for a while.
 */
function sessionFor(origin: string, servers: TrustedServers): Session {
  const ses = session.fromPartition(`persist:server ${origin}`);
  // Chromium names only the worst problem of a certificate, so `accepts` looks for the others itself.
  ses.setCertificateVerifyProc(({ hostname, certificate, verificationResult }, answer) => {
    if (!isUnknown(origin, hostname, verificationResult)) return answer(LIKE_CHROMIUM);
    if (servers.accepts(origin, chainOf(certificate), hostOf(origin))) return answer(ACCEPT);
    refused.add(origin);
    answer(LIKE_CHROMIUM);
  });
  ses.setUserAgent(`${app.userAgentFallback} ${SERVER_WINDOW}`);
  // Copying text, the picture on the whole screen, and the microphone for a voice-over.
  const mayUse = (permission: string, from: string, media: readonly (string | undefined)[]): boolean => (
    URL.parse(from)?.origin === origin
    && (permission === 'clipboard-sanitized-write' || permission === 'fullscreen'
      || (permission === 'media' && media.length > 0 && media.every((kind) => kind === 'audio'))));
  ses.setPermissionCheckHandler((_contents, permission, from, { mediaType }) => mayUse(permission, from, [mediaType]));
  ses.setPermissionRequestHandler((_contents, permission, answer, details) => answer(
    mayUse(permission, details.requestingUrl, ('mediaTypes' in details && details.mediaTypes) || [])));
  return ses;
}

let checks = 0;

/** What the person waits for. Something else that they do ends it, so that no window opens over that later. */
let waiting: AbortController | undefined;

/**
 * Looks at a server before anything of the person goes there. This happens in a session without cookies that ends
 * here and accepts a certificate nobody knows, so what it brings back proves nothing until the person has compared it.
 * Null when the server is the one it should be.
 */
async function check(origin: string, servers: TrustedServers, signal: AbortSignal, accepted?: string): Promise<Exclude<ServerAnswer, { state: 'opened' }> | null> {
  const stranger = session.fromPartition(`server check ${checks += 1}`);
  let shown: Certificate | undefined;
  stranger.setCertificateVerifyProc(({ hostname, certificate, verificationResult }, answer) => {
    if (!isUnknown(origin, hostname, verificationResult)) return answer(LIKE_CHROMIUM);
    shown ??= certificate;
    answer(certificate.data === shown.data ? ACCEPT : LIKE_CHROMIUM);
  });
  const get = (path: string) => stranger.fetch(origin + path, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]) });
  try {
    const response = await get('/login');
    if (isDown(response.status)) return { state: 'unreachable' };
    // An editor without a login, such as the one of this app, would have no way back in a full screen.
    if (!(await response.text()).includes('action="/login')) return { state: 'not-openchatcut' };
  } catch (error) {
    return { state: String(error).includes('ERR_CERT_') ? 'bad-certificate' : 'unreachable' };
  }
  const chain = chainOf(shown);
  const host = hostOf(origin);
  if (!chain.length || servers.accepts(origin, chain, host)) return null;
  // Behind another proxy than ours, the highest certificate that the connection shows has to do.
  const offered = await get(ROOT_PATH).then(async (response) => [new X509Certificate(await response.text())]).catch(() => []);
  const root = rootOf([...chain, ...offered], host);
  if (!root) return { state: 'bad-certificate' };
  if (root.fingerprint256 !== accepted) {
    return { state: 'unknown-certificate', host, fingerprint: root.fingerprint256, isChanged: servers.has(origin) };
  }
  servers.trust(origin, root);
  return null;
}

/** A name in the folder that is still free, as browsers do it. */
function freePath(folder: string, filename: string): string {
  const { name, ext } = parse(basename(filename));
  let path = join(folder, name + ext);
  for (let number = 1; existsSync(path); number += 1) path = join(folder, `${name} (${number})${ext}`);
  return path;
}

/** Electron asks where to save a file. Its dialog does not listen to a controller, and a full screen has no list of downloads. */
function saveInDownloads(item: DownloadItem): void {
  const path = freePath(app.getPath('downloads'), item.getFilename());
  item.setSavePath(path);
  item.once('done', (_event, state) => {
    const failed = dialogTitle('下载未完成', 'The download did not finish');
    new Notification({ title: basename(path), body: state === 'completed' ? path : failed }).show();
  });
}

function closeWithUnsavedChanges(win: BrowserWindow): void {
  let attempts = 0;
  win.on('close', () => { attempts += 1; });
  // The page wants to stay while the server misses changes. It has begun to keep them in its own storage by now, and
  // offers them at the next visit, so a second time it can go. A reload is no attempt to close, and is given up.
  win.webContents.on('will-prevent-unload', (event) => {
    if (attempts > 1) event.preventDefault();
    else if (attempts === 1) setTimeout(() => { if (!win.isDestroyed()) win.close(); }, LAST_WRITE_MS);
  });
}

/** Resolves once there is something to see. */
async function openWindow({ origin, url }: ServerAddress, ses: Session, parent: BrowserWindow, signal: AbortSignal): Promise<ServerAnswer> {
  const handheld = isHandheldWindow(parent);
  const win = new BrowserWindow({
    ...resolveInitialDesktopWindowBounds(screen.getDisplayMatching(parent.getBounds()).workArea),
    show: false,
    backgroundColor: '#101010',
    title: APP_NAME,
    webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  installResponsiveWindowScale(win);
  installDesktopPageGuards(win, origin);
  installTextContextMenu(win);
  closeWithUnsavedChanges(win);
  const onDownload = (_event: unknown, item: DownloadItem) => { if (handheld) saveInDownloads(item); };
  ses.on('will-download', onDownload);
  // Without the project list there is nothing to come back to, and nothing that a new start of the app would show.
  const follow = () => win.close();
  parent.once('closed', follow);
  win.once('closed', () => {
    parent.off('closed', follow);
    windows.delete(origin);
    ses.off('will-download', onDownload);
    if (!parent.isDestroyed()) focusExistingWindow(parent);
  });

  const page = win.webContents;
  const hasArrived = await new Promise<boolean>((resolve) => {
    page.once('did-navigate', (_event, _url, status) => resolve(!isDown(status)));
    win.loadURL(handheld ? handheldPageUrl(url) : url).catch(() => resolve(false));
    setTimeout(resolve, ANSWER_MS, false);
    signal.addEventListener('abort', () => resolve(false));
  });
  if (!hasArrived) {
    win.destroy();
    return { state: refused.has(origin) ? 'needs-restart' : 'unreachable' };
  }
  windows.set(origin, win);
  // From here on an empty page would leave the person in a full screen without a way out, so the app takes over.
  const lose = (state: LostServer['state']) => {
    if (win.isDestroyed()) return;
    win.destroy();
    if (!parent.isDestroyed()) parent.webContents.send(SERVER_CHANNELS.lost, { origin, state } satisfies LostServer);
  };
  page.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    const ABORTED = -3; // Another page takes its place.
    if (isMainFrame && code !== ABORTED) lose('unreachable');
  });
  // The page can come without its program, when the network changes on the way. Then it stays empty.
  let emptyCheck: NodeJS.Timeout | undefined;
  page.on('did-navigate', (_event, _url, status) => {
    clearTimeout(emptyCheck);
    if (isDown(status)) lose('unreachable');
  });
  const checkForEmptyPage = () => {
    emptyCheck = setTimeout(() => {
      if (win.isDestroyed()) return;
      void page.executeJavaScript(`document.body.innerText.trim() === ''`).then((isEmpty) => { if (isEmpty === true) lose('unreachable'); }, () => undefined);
    }, ANSWER_MS);
  };
  if (!page.isLoading()) checkForEmptyPage();
  page.on('did-finish-load', checkForEmptyPage);
  page.on('render-process-gone', (_event, { reason }) => { if (reason !== 'clean-exit') lose('stopped'); });
  win.show();
  setHandheldWindow(win, handheld);
  return { state: 'opened', origin };
}

/** `accepted` is the fingerprint of the certificate that the person has compared, if they were asked. */
export async function connectToServer(parent: BrowserWindow, servers: TrustedServers, text: string, accepted?: string): Promise<ServerAnswer> {
  waiting?.abort();
  const { signal } = waiting = new AbortController();
  const address = parseServerAddress(text);
  if (!address) return { state: 'bad-address' };
  const open = windows.get(address.origin);
  if (open) {
    focusExistingWindow(open);
    return { state: 'opened', origin: address.origin };
  }
  const problem = await check(address.origin, servers, signal, accepted);
  if (problem) return problem;
  return signal.aborted ? { state: 'unreachable' } : openWindow(address, sessionFor(address.origin, servers), parent, signal);
}

export function installServerConnection(trustedOrigin: string): void {
  const servers = new TrustedServers(join(app.getPath('userData'), 'trusted-servers.json'));
  ipcMain.handle(SERVER_CHANNELS.connect, trustedDesktopHandler(trustedOrigin, (event, address: unknown, accepted: unknown) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    if (!parent || typeof address !== 'string' || (accepted !== undefined && typeof accepted !== 'string')) {
      throw new Error('invalid server address');
    }
    return connectToServer(parent, servers, address, accepted);
  }));
  ipcMain.handle(SERVER_CHANNELS.giveUp, trustedDesktopHandler(trustedOrigin, () => waiting?.abort()));
}

/** The app was started again on a handheld while such a window covers it. */
export function focusHandheldServer(): boolean {
  const win = [...windows.values()].findLast(isHandheldWindow);
  if (win) focusExistingWindow(win);
  return !!win;
}
