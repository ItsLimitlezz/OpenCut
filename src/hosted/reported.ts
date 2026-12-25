import { showAppToast } from '../ui/appToast';
import { hostedPage } from './hostedMode';
import { goToLogin } from './leaving';
import { codeOf, messageOf } from './retry';

/** Tells the person when something failed on the server. Returns whether it worked. */
export async function reported(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    if (!hostedPage()) throw error;
    if (codeOf(error) === 'unauthenticated') void goToLogin();
    else showAppToast(messageOf(error), { error: true });
    return false;
  }
}
