// The web listener: a second address of "occ serve" with the editor for people who have an account.
import { createServer, type Server } from 'node:http';
import { registerProductAssetRoot } from '../product-assets.ts';
import { createGate, type GateOptions } from './gate.ts';
import { createKeyAccess } from './key-access.ts';
import { mountEditorRoutes } from './mount.ts';
import { proveOwnCalls } from './own-calls.ts';
import { sendEditorFile } from './page.ts';
import { routeTable, type RouteParts } from './routes.ts';

/** What the other parts of the web editor bring along. */
export type WebParts = Pick<GateOptions, 'accounts' | 'handleLogin' | 'sessionToken'>
  & Pick<RouteParts, 'handleProjectStore' | 'mediaRoutes'>;

export interface WebServerOptions extends WebParts, Pick<GateOptions, 'origin'>, Pick<RouteParts, 'api'> {
  /** The folder with the built editor. */
  readonly distDir: string;
}

/** Not listening yet. It must listen on 127.0.0.1 only: the editor's own routes trust that address. */
export async function createWebServer(options: WebServerOptions): Promise<Server> {
  const server = createServer();
  registerProductAssetRoot(options.distDir); // Fonts, voice samples and the like, which some routes read as files.
  proveOwnCalls();
  const gate = createGate({
    ...options,
    routes: routeTable(options),
    answerKey: createKeyAccess(options),
    forward: await mountEditorRoutes(server),
    sendEditorFile: (req, res, pathname, user) => sendEditorFile(req, res, options.distDir, pathname, user),
  });
  return server.on('request', gate);
}
