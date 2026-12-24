// Puts the parts of the web editor together: accounts, the project store and the media routes.
import type { WebParts } from './server.ts';

export async function openWebParts(origin: string): Promise<WebParts> {
  throw new Error(`This build has no accounts yet, so it cannot serve the editor at ${origin}. Start it without --web-origin.`);
}
