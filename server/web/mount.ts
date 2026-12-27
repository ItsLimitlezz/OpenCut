// The editor's own server routes, for the gate to put behind itself.
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { mountAssemblyAiProxy } from '../../desktop/embedded-server.ts';
import { createMiniConnect } from '../../desktop/mini-connect.ts';
import { serverPlugins } from '../plugins/index.ts';

/**
 * By name, so that a new plugin does not start here by accident. Left out are those that show folders of
 * this machine that nobody approved, or open another address, and the project store, for which the web has its own answers.
 */
export const MOUNTED: ReadonlySet<string> = new Set([
  'request-shape-gate', 'system-fonts', 'storage-lifecycle', 'llm-proxy', 'jev', 'xai-oauth', 'agent-runs',
  'skill-files', 'skill-install', 'skill-exec', 'extension-store', 'external-agent',
  'codex-agent', 'copilot-agent', 'claude-code-agent', 'settings',
  'export-stage', 'export', 'upload-post', 'export-qa', 'upload-multipart', 'upload', 'extract-audio',
  'hf-proxy', 'local-media', 'asr-models', 'model-packs', 'assemblyai-upload', 'transcription', 'extract-frames',
  'scene-detection', 'object-tracking', 'auto-grade', 'media-preview', 'isolate-voice', 'normalize-media',
  'probe-media', 'image-generation', 'voice-generation', 'sound-generation', 'music-generation',
  'video-generation', 'generation-progress', 'subtitle-export', 'stock-search', 'firecrawl', 'e2b',
].map((name) => `openchatcut-${name}`));

/** Starts them. They stop what they run when `server` closes. */
export async function mountEditorRoutes(server: Server): Promise<(req: IncomingMessage, res: ServerResponse) => void> {
  const app = createMiniConnect((error) => console.error('[web] a route of the editor failed:', error));
  mountAssemblyAiProxy(app);
  const host = {
    middlewares: { use: app.use },
    httpServer: server,
    config: { logger: { info: console.log, warn: console.warn, error: console.error } },
  } as unknown as ViteDevServer;
  const plugins = serverPlugins({ projectStoreHttp: false }).filter(({ name }) => MOUNTED.has(name));
  if (plugins.length !== MOUNTED.size) throw new Error('A server plugin that the web editor needs has another name now.');
  for (const plugin of plugins) {
    const { configureServer } = plugin;
    await (configureServer as (this: void, server: ViteDevServer) => Promise<void> | void)(host);
  }
  return app.handle;
}
