// A renderer takes its picture as soon as no delayRender handle is left. On a busy machine
// it can look at any moment, so the page must not be ready before the clips hold theirs.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { openBrowser } from '@remotion/renderer';

const { outputFiles: [script] } = await build({
  stdin: {
    contents: `
      import { useLayoutEffect } from 'react';
      import { createRoot } from 'react-dom/client';
      import { delayRender } from 'remotion';
      import { TimelineReadinessGate } from './TimelineReadinessGate';
      const seen = [];
      let ready = window.remotion_renderReady;
      Object.defineProperty(window, 'remotion_renderReady', { get: () => ready, set: (value) => {
        if (value && !ready) seen.push('ready');
        ready = value;
      } });
      function Clip() {
        useLayoutEffect(() => { seen.push('clip'); const held = delayRender('clip'); setTimeout(() => {
          remotion_delayRenderHandles = remotion_delayRenderHandles.filter((handle) => handle !== held);
          window.finished = seen;
        }, 200); }, []);
        return null;
      }
      createRoot(document.body.appendChild(document.createElement('div')))
        .render(<TimelineReadinessGate state={{ items: [], tracks: [] }}>{() => <Clip />}</TimelineReadinessGate>);
    `,
    resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    loader: 'tsx',
  },
  bundle: true, write: false, jsx: 'automatic', format: 'esm', logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
});
const server = createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': request.url === '/page.js' ? 'text/javascript' : 'text/html' });
  response.end(request.url === '/page.js' ? script!.contents : '<!doctype html><body><script type="module" src="/page.js"></script></body>');
}).listen(0, '127.0.0.1');
await new Promise((resolve) => { server.once('listening', resolve); });
const address = server.address();
assert(address && typeof address !== 'string');
const browser = await openBrowser('chrome', { logLevel: 'error' });
try {
  const page = await browser.newPage({ context: () => null, logLevel: 'error', indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
  await page.goto({ url: `http://127.0.0.1:${address.port}/`, timeout: 30_000 });
  const evaluate = page.evaluate as unknown as (source: string) => Promise<string[]>;
  const seen = await evaluate.call(page, `new Promise((resolve, reject) => {
    const look = setInterval(() => window.finished && (clearInterval(look), resolve(window.finished)), 20);
    setTimeout(() => reject(new Error('the clip never appeared')), 20000);
  })`);
  assert.deepEqual(seen, ['clip'], 'the page said it was ready before its clip held a handle');
} finally {
  await browser.close({ silent: true });
  server.close();
}
console.log('timelineReadinessGate.verify: ok');
