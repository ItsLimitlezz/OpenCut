import { SERVER_WINDOW } from '../../shared/server-connection';
import { hostedPage } from './hostedMode';
import { readyToLeave } from './leaving';

async function leave(): Promise<void> {
  if (await readyToLeave()) (window.top ?? window).close();
}

/** The way out of the window that the desktop app opened for this server, which has no title bar on a handheld. Null in a browser. */
export const backToApp = hostedPage() && navigator.userAgent.includes(SERVER_WINDOW) ? leave : null;
