// Download the Google fonts of the built-in caption styles and templates, for a renderer without internet.
//
//   node scripts/sync-google-fonts.mjs <folder>   <folder> is fonts/google in the render bundle or in assets/
//   node scripts/sync-google-fonts.mjs --pin      after a change of FONTS or an update of @remotion/google-fonts
//
// The renderer looks for SHA256SUMS there (src/fonts/googleFonts.ts) and loads the fonts it lists
// from the folder instead of from Google. Licenses: assets/fonts/LICENSES.md.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchArchive } from './sync-whisper-cli.mjs';

const FONTS = [
  'Anton', 'Archivo Black', 'Bangers', 'Barlow Condensed', 'Bowlby One', 'Caveat', 'Cormorant Garamond', 'DM Sans',
  'Dancing Script', 'Fraunces', 'Fredoka', 'Inter', 'Inter Tight', 'Libre Baskerville', 'Montserrat', 'Mulish',
  'Newsreader', 'Nunito', 'Oswald', 'Pinyon Script', 'Playfair Display', 'Roboto', 'Sora', 'Space Mono',
  'Special Elite', 'Unbounded', 'VT323',
];
/** Google never changes a file under the same address: it has the version of the font in it. */
const SOURCE = 'https://fonts.gstatic.com/s/';
const PINNED = new URL('google-fonts.sha256', import.meta.url);

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** `sums` is the text of a SHA256SUMS file. It is written last, so a folder that has it is complete. */
export async function installFonts(sums, folder, download = fetchArchive) {
  const files = sums.trim().split('\n').map((line) => line.split('  '));
  async function install([sha256, name]) {
    const path = join(folder, name);
    const installed = await readFile(path).catch(() => null);
    if (installed && sha256Of(installed) === sha256) return;
    const bytes = await download(SOURCE + name);
    const actual = sha256Of(bytes);
    if (actual !== sha256) throw new Error(`refusing ${name}: its sha256 is ${actual}, pinned is ${sha256}`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(`${path}.part`, bytes);
    await rename(`${path}.part`, path);
  }
  for (let next = 0; next < files.length; next += 8) await Promise.all(files.slice(next, next + 8).map(install));
  await writeFile(join(folder, 'SHA256SUMS'), sums);
}

/** Every file that the installed @remotion/google-fonts would load for FONTS. */
export async function fontFiles() {
  const names = await Promise.all(FONTS.map(async (font) => {
    const { getInfo } = await import(`@remotion/google-fonts/${font.replaceAll(' ', '')}`);
    const urls = Object.values(getInfo().fonts).flatMap((weights) => Object.values(weights).flatMap(Object.values));
    return urls.map((url) => url.slice(SOURCE.length));
  }));
  return [...new Set(names.flat())].sort();
}

async function pin() {
  const lines = [];
  for (const name of await fontFiles()) lines.push(`${sha256Of(await fetchArchive(SOURCE + name))}  ${name}\n`);
  await writeFile(PINNED, lines.join(''));
}

async function main([target]) {
  if (!target) throw new Error('usage: node scripts/sync-google-fonts.mjs <folder>|--pin');
  if (target === '--pin') await pin();
  else await installFonts(await readFile(PINNED, 'utf8'), target);
  console.log(`[google-fonts] ${FONTS.length} fonts ${target === '--pin' ? 'pinned' : `ready in ${target}`}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[google-fonts] ${error.message}`);
    process.exitCode = 1;
  });
}
