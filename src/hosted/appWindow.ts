import { SERVER_WINDOW } from '../../shared/server-connection';
import { hostedPage } from './hostedMode';
import { readyToLeave } from './leaving';

/** The way out of the window that the desktop app opened for this server, which has no title bar on a handheld. Null in a browser. */
export const backToApp = hostedPage() && navigator.userAgent.includes(SERVER_WINDOW)
  ? async (): Promise<void> => { if (await readyToLeave()) window.close(); }
  : null;
