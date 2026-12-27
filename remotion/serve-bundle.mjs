// Serve bundle for the server-side render pipeline: webpack the Remotion
// entry once, overlay product assets, and keep <serveUrl>/media/uploads pointed
// at the live upload directory. render.mjs consumes getServeUrl(); the two
// exported setters are re-exported from there so import sites are unchanged.
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appendFile, cp, mkdir, mkdtemp, readlink, rm, symlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_POINT = path.join(REPO_ROOT, 'remotion', 'index.ts');
/** Product-bundled static files (fonts, thumbs, SFX, …) — NOT user uploads. */
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
/** User/runtime media root (only media/uploads under public/). */
const PUBLIC_DIR = path.join(REPO_ROOT, 'public');
const UPLOAD_DIR = path.join(PUBLIC_DIR, 'media', 'uploads');

// Bundling is expensive (webpack over the whole app + @babel/standalone), so we
// build the serve bundle once and reuse the serveUrl across every render.
let bundlePromise;
/** The worker that builds the serve bundle right now. */
let builder;
/** How Node ends a thread that has nothing left to do while its module still awaits something. */
const NEVER_SETTLED = 13;

// Desktop packaging version: There is no src/ source code and webpack at runtime, and the serve bundle is pre-packaged during the packaging period.
// Point in via CC_REMOTION_BUNDLE at startup (writable directory - uploads symlink needs to be written in);
// Headless browser equivalent CC_BROWSER_EXECUTABLE points to the chrome-headless-shell distributed with the package
// (Default undefined = Remotion self-seeking/self-downloading, dev behavior remains unchanged).

// The asset directory defaults to public/media/uploads; the dev server side can be customized by MEDIA_DIR——
// server/plugins/export injects provider (read keystore). The standalone script remains the default.
let uploadsDirProvider = () => UPLOAD_DIR;
let linkedDir = null; // <serveUrl>/media/uploads symlink currently points to; reconnect when the directory changes

/** @param {() => string} fn returns the absolute path of the current asset directory*/
export function setUploadsDirProvider(fn) { uploadsDirProvider = fn; }

async function buildServeUrl() {
  // Create the temp bundle dir up front, mirroring @remotion/bundler's own
  // mkdtemp pattern, so a failed build (e.g. ENOSPC while copying assets/)
  // can remove its partial output instead of leaking it into the OS temp dir.
  const serveUrl = await mkdtemp(path.join(tmpdir(), 'remotion-webpack-bundle-'));
  try {
    let code = await buildInWorker(serveUrl);
    // webpack waits forever when another process finishes writing the same cache first.
    if (code === NEVER_SETTLED) code = await buildInWorker(serveUrl);
    if (code !== 0) throw new Error('The render bundle was not finished.');
  } catch (error) {
    await rm(serveUrl, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  // Live-link runtime uploads: push_asset / upload / paste / image-gen write files
  // AFTER this one-time snapshot, and a stale snapshot makes the headless renderer
  // 404 them (stills come out blank; <video> decodes the 404 page as
  // MEDIA_ELEMENT_ERROR). Replace the snapshot dir with a symlink to the real
  // uploads dir so every render sees the live files — no per-render copying.
  await relinkUploads(serveUrl);
  return serveUrl;
}

/** webpack keeps its thread busy for many seconds, and on the main thread a server could answer nobody meanwhile. */
async function buildInWorker(outDir) {
  builder = new Worker(path.join(REPO_ROOT, 'remotion', 'serve-bundle-worker.mjs'), { workerData: outDir });
  const [code] = await once(builder, 'exit').finally(() => { builder = undefined; }); // Rejects with the error of the worker.
  return code;
}

/** webpack hits the serve bundle + public override (not relink - that's a runtime responsibility).*/
export async function buildBundle(outDir) {
  // Only here, because it loads all of webpack, and a server with a finished bundle never needs it.
  const { bundle } = await import('@remotion/bundler');
  const serveUrl = await bundle({
    entryPoint: ENTRY_POINT,
    // Product static at assets/ (same URL paths as before when under public/).
    publicDir: ASSETS_DIR,
    ...(outDir ? { outDir } : {}),
    // GLSL shaders are imported as strings via Vite's `?raw`; teach the export
    // bundle's webpack the same trick (asset/source = raw text module).
    webpackOverride: (config) => ({
      ...config,
      resolve: {
        ...config.resolve,
        extensionAlias: {
          ...config.resolve?.extensionAlias,
          '.js': ['.js', '.ts', '.tsx'],
        },
      },
      module: {
        ...config.module,
        rules: [...(config.module?.rules ?? []), { test: /\.frag$/, type: 'asset/source' }],
      },
    }),
  });
  // Remotion copies publicDir under serveUrl/public; app uses root-absolute
  // paths (/fonts, /audio, …) like Vite — overlay product assets at serve root.
  await cp(ASSETS_DIR, serveUrl, { recursive: true });
  // The list of the Google fonts beside the bundle (src/fonts/googleFonts.ts). An empty one if
  // there is none, because a missing file would put an error into the log of every render.
  const googleFonts = path.join(serveUrl, 'fonts', 'google');
  await mkdir(googleFonts, { recursive: true });
  await appendFile(path.join(googleFonts, 'SHA256SUMS'), '');
  // User uploads live separately under public/media/uploads (or MEDIA_DIR);
  // relinkUploads() points serveUrl/media/uploads at the live upload dir.
  return serveUrl;
}

/**
 * Delete the serve bundle this process webpacked into the OS temp dir (~150 MB
 * each); the next getServeUrl() builds a fresh one. For scripts that render
 * and exit, such as the render verifies: nothing else removes it. A prebuilt
 * CC_REMOTION_BUNDLE is never touched.
 */
export async function disposeServeBundle() {
  const pending = bundlePromise;
  if (!pending || process.env.CC_REMOTION_BUNDLE) return;
  bundlePromise = undefined;
  uploadsLive = false;
  linkedDir = null;
  await builder?.terminate(); // A build that has not finished removes its own output.
  const serveUrl = await pending.catch(() => null);
  if (!serveUrl) return;
  // media/uploads is normally a symlink (junction on Windows) to the live
  // uploads dir: unlink it on its own first, so the recursive delete below can
  // only ever see the bundle's own files. A real directory here is the per-call
  // copy fallback and goes with the bundle.
  await rm(path.join(serveUrl, 'media', 'uploads'), { force: true }).catch(() => {});
  await rm(serveUrl, { recursive: true, force: true });
}

/** During the packaging period, pre-load serve bundle to outDir (desktop/prebuild-remotion.mts).*/
export async function prebuildServeBundle(outDir) {
  await rm(outDir, { recursive: true, force: true });
  return buildBundle(outDir);
}

// Point <serveUrl>/media/uploads to the current asset directory (default or MEDIA_DIR custom).
async function relinkUploads(serveUrl) {
  const dir = uploadsDirProvider();
  await mkdir(dir, { recursive: true });
  const linkPath = path.join(serveUrl, 'media', 'uploads');
  try {
    // Leave a link that is right: another process may be rendering through it.
    if (await readlink(linkPath).catch(() => null) !== dir) {
      await rm(linkPath, { recursive: true, force: true });
      // Win32 uses junction: the directory soft link requires administrator/developer mode, junction is privilege-free (requires absolute path, dir is always absolute)
      await symlink(dir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    }
    uploadsLive = true;
    linkedDir = dir;
  } catch {
    uploadsLive = false; // symlink unavailable → getServeUrl falls back to per-call copy
  }
}

// True when <serveUrl>/media/uploads is a symlink to the live uploads dir.
let uploadsLive = false;

// Return the cached serve bundle. Normal path: uploads are symlinked (live), nothing to
// sync. Fallback (no symlink support): re-copy the uploads dir on each call so runtime
// uploads still render, at the old per-render copy cost.
export async function getServeUrl() {
  if (!bundlePromise) {
    const prebuilt = process.env.CC_REMOTION_BUNDLE;
    const pending = prebuilt
      ? relinkUploads(prebuilt).then(() => prebuilt)  // Pre-bundle: skip webpack and only take over uploads
      : buildServeUrl();
    // A failed build (ENOSPC, killed webpack, corrupted cache) must not be
    // replayed for the rest of the process life: clear the cache so the next
    // render retries into a fresh temp bundle.
    const guarded = pending.catch((error) => {
      if (bundlePromise === guarded) bundlePromise = undefined;
      uploadsLive = false;
      linkedDir = null;
      throw error;
    });
    bundlePromise = guarded;
  }
  const current = bundlePromise;
  const serveUrl = await current;
  if (bundlePromise !== current) throw new Error('The render bundle was deleted.'); // By disposeServeBundle().
  const dir = uploadsDirProvider();
  if (uploadsLive && dir !== linkedDir) {
    await relinkUploads(serveUrl); // MEDIA_DIR changes during runtime (the normal path is.env change→machine restart)
  }
  if (!uploadsLive) {
    await mkdir(dir, { recursive: true }); // ensure exists: cp must never ENOENT-race
    await cp(dir, path.join(serveUrl, 'media', 'uploads'), { recursive: true });
  }
  return serveUrl;
}
