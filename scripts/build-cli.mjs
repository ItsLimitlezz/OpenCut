// Bundle the occ CLI into runnable ESM, so it can be linked (`npm link`, or `bin`
// on install) instead of only running through tsx from a checkout.
//
//   node scripts/build-cli.mjs [output folder, default cli-dist]
//
//   occ.mjs        cli/main.ts: `occ remote`, on Node built-ins alone, so this one
//                  file can be copied to another machine
//   occ-library.mjs cli/library-router.ts: `occ backup`, `user` and `where`, which start fast
//   occ-local.mjs  cli/router.ts: every other command. occ.mjs loads both on demand
//   job-worker.mjs server/headless/job-worker.ts: the process in which occ-local.mjs runs a job
//   document-worker.mjs server/headless/document-worker.ts: its thread for large projects
//
// None is split further. A chunk loaded later could come from a newer build than
// the service that is running. The worker is loaded later, so both carry the id of their build.
//
// packages: 'external' keeps node_modules out of the bundle: @remotion/renderer,
// @modelcontextprotocol/sdk, ffmpeg-static and friends carry native binaries and
// resolved paths that must stay real files on disk — the same reasoning as the
// desktop main build (scripts/…/build-desktop-main inside package.json).
import { build } from 'esbuild';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(process.argv[2] ?? resolve(root, 'cli-dist'));

const buildId = randomUUID();

const bundle = (entry, name, options) => build({
  entryPoints: [resolve(root, entry)],
  outfile: resolve(outdir, name),
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  define: { 'process.env.OCC_BUILD_ID': JSON.stringify(buildId) },
  ...options,
});

const routersInFilesOfTheirOwn = {
  name: 'routers-in-files-of-their-own',
  setup({ onResolve }) {
    onResolve({ filter: /^\.\/router\.ts$/ }, () => ({ path: './occ-local.mjs', external: true }));
    onResolve({ filter: /^\.\/library-router\.ts$/ }, () => ({ path: './occ-library.mjs', external: true }));
  },
};

await Promise.all([
  bundle('cli/main.ts', 'occ.mjs', { banner: { js: '#!/usr/bin/env node' }, plugins: [routersInFilesOfTheirOwn] }),
  bundle('cli/router.ts', 'occ-local.mjs'),
  bundle('cli/library-router.ts', 'occ-library.mjs'),
  bundle('server/headless/job-worker.ts', 'job-worker.mjs'),
  bundle('server/headless/document-worker.ts', 'document-worker.mjs'),
]);
process.stdout.write(`[build:cli] ${outdir}/occ.mjs, occ-local.mjs, occ-library.mjs, job-worker.mjs and document-worker.mjs\n`);
