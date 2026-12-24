// Puts the parts of the web editor together: accounts, the project store and the media routes.
import { purgedProjectIds } from '../external-agent/projects.ts';
import { setMediaCheck } from '../headless/operations/editor.ts';
import { openAccounts } from './accounts.ts';
import { handleLogin, sessionToken } from './login.ts';
import { assertReadableMedia } from './media-access.ts';
import { mediaRoutes } from './media-routes.ts';
import { handleWebProjectStore } from './project-store.ts';
import type { WebParts } from './server.ts';

export async function openWebParts(origin: string): Promise<WebParts> {
  const accounts = openAccounts();
  for (const projectId of await purgedProjectIds()) accounts.forgetProject(projectId);
  setMediaCheck((user, part) => assertReadableMedia(accounts, user, part));
  return {
    accounts,
    handleLogin: (req, res) => handleLogin(req, res, { accounts, origin }),
    sessionToken,
    handleProjectStore: handleWebProjectStore,
    mediaRoutes,
  };
}
