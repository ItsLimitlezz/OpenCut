// Bundle the occ CLI into runnable ESM, so it can be linked (`npm link`, or `bin`
// on install) instead of only running through tsx from a checkout.
//
//   node scripts/build-cli.mjs [output folder, default cli-dist]
//
//   occ.mjs        cli/main.ts: `occ remote`, on Node built-ins alone, so this one
//                  file can be copied to another machine
//   occ-local.mjs  cli/router.ts: every other command, loaded by occ.mjs on demand
//
// Neither is split further. A chunk loaded later could come from a newer build than
// the service that is running.
//
// packages: 'external' keeps node_modules out of the bundle: @remotion/renderer,
// @modelcontextprotocol/sdk, ffmpeg-static and friends carry native binaries and
// resolved paths that must stay real files on disk — the same reasoning as the
// desktop main build (scripts/…/build-desktop-main inside package.json).
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outdir = resolve(process.argv[2] ?? resolve(root, 'cli-dist'));

const bundle = (entry, name, options) => build({
  entryPoints: [resolve(root, 'cli', entry)],
  outfile: resolve(outdir, name),
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  sourcemap: true,
  ...options,
});

const routerInSecondFile = {
  name: 'router-in-second-file',
  setup({ onResolve }) {
    onResolve({ filter: /^\.\/router\.ts$/ }, () => ({ path: './occ-local.mjs', external: true }));
  },
};

await Promise.all([
  bundle('main.ts', 'occ.mjs', { banner: { js: '#!/usr/bin/env node' }, plugins: [routerInSecondFile] }),
  bundle('router.ts', 'occ-local.mjs'),
]);
process.stdout.write(`[build:cli] ${outdir}/occ.mjs and occ-local.mjs\n`);
