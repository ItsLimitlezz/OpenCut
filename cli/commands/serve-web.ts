// The part of `occ serve` that offers the editor to people who log in. Off without --web-origin.
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import type { HeadlessApi } from '../../server/headless/http.ts';
import { flagText, type CommandLine } from '../args.ts';
import { UsageError } from '../errors.ts';

export const WEB_FLAGS = ['web-origin', 'web-port', 'web-dir'] as const;

export interface WebFlags {
  readonly origin: string;
  readonly port: number;
  readonly distDir: string;
}

export function webFlags(line: CommandLine): WebFlags | undefined {
  const [given, port = '5200', dir = 'dist'] = WEB_FLAGS.map((name) => flagText(line, name));
  if (given === undefined) {
    if (WEB_FLAGS.some((name) => line.flags.has(name))) throw new UsageError('--web-port and --web-dir need --web-origin, the address that people open.');
    return undefined;
  }
  const url = URL.parse(given);
  const isOrigin = url !== null && url.origin === given.replace(/\/$/, '');
  if (!isOrigin || !(url.protocol === 'https:' || (url.protocol === 'http:' && /^(?:localhost|127\.0\.0\.1)$/.test(url.hostname)))) {
    throw new UsageError('--web-origin must be the https address that people open, without a path, such as https://edit.example.org. Only localhost and 127.0.0.1 may use http.');
  }
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new UsageError('--web-port must be a port from 0 to 65535');
  if (process.env.OPENCHATCUT_EDITOR_URL?.trim()) {
    throw new UsageError('OPENCHATCUT_EDITOR_URL is for an editor without accounts. Unset it to use --web-origin.');
  }
  const distDir = resolve(dir);
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new UsageError(`${distDir} has no built editor. Run "npm run build" in the checkout, or name the folder with --web-dir.`);
  }
  return { origin: url.origin, port: Number(port), distDir };
}

/** Not listening yet. Loaded only now, because the editor's routes bring much along that the service alone does not need. */
export async function openWebServer({ origin, distDir }: WebFlags, api: HeadlessApi): Promise<Server> {
  const { openWebParts } = await import('../../server/web/parts.ts');
  const { keepMediaInCloud } = await import('../../server/web/cloud-media.ts');
  const { createWebServer } = await import('../../server/web/server.ts');
  const parts = await openWebParts(origin);
  const server = await createWebServer({ ...parts, origin, distDir, api });
  const stopCopying = keepMediaInCloud();
  return server.once('close', () => {
    stopCopying();
    parts.accounts.close();
  });
}
