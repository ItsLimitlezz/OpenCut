// Google font loader boundary. Catalog/search metadata lives in
// googleFontCatalog.ts so editor controls never evaluate this module.
import { loadFontFromInfo } from '@remotion/google-fonts/from-info';
import { getRemotionEnvironment } from 'remotion';
import {
  GOOGLE_FONT_CATALOG,
  isGenericFontFamily,
  resolveCanonicalFamily,
} from './googleFontCatalog';
export {
  FONT_CATALOG,
  isLoadableFontFamily,
  searchFontCatalog,
} from './googleFontCatalog';
import {
  ensureLocalFont,
  findLocalFont,
  registerLocalFonts,
} from './localFonts';

type FontInfo = Parameters<typeof loadFontFromInfo>[0];

// Runtime-selected, finite imports are intentional: Vite emits one discoverable
// chunk per family instead of bundling every @remotion/google-fonts loader.
async function googleFont(family: string): Promise<{ getInfo: () => FontInfo }> {
  switch (family) {
    case 'Anton': return import('@remotion/google-fonts/Anton');
    case 'Archivo Black': return import('@remotion/google-fonts/ArchivoBlack');
    case 'Bangers': return import('@remotion/google-fonts/Bangers');
    case 'Barlow Condensed': return import('@remotion/google-fonts/BarlowCondensed');
    case 'Bowlby One': return import('@remotion/google-fonts/BowlbyOne');
    case 'Caveat': return import('@remotion/google-fonts/Caveat');
    case 'Cormorant Garamond': return import('@remotion/google-fonts/CormorantGaramond');
    case 'DM Sans': return import('@remotion/google-fonts/DMSans');
    case 'Dancing Script': return import('@remotion/google-fonts/DancingScript');
    case 'Fraunces': return import('@remotion/google-fonts/Fraunces');
    case 'Fredoka': return import('@remotion/google-fonts/Fredoka');
    case 'Inter': return import('@remotion/google-fonts/Inter');
    case 'Inter Tight': return import('@remotion/google-fonts/InterTight');
    case 'LXGW WenKai TC': return import('@remotion/google-fonts/LXGWWenKaiTC');
    case 'Libre Baskerville': return import('@remotion/google-fonts/LibreBaskerville');
    case 'Montserrat': return import('@remotion/google-fonts/Montserrat');
    case 'Mulish': return import('@remotion/google-fonts/Mulish');
    case 'Newsreader': return import('@remotion/google-fonts/Newsreader');
    case 'Noto Serif SC': return import('@remotion/google-fonts/NotoSerifSC');
    case 'Noto Serif TC': return import('@remotion/google-fonts/NotoSerifTC');
    case 'Nunito': return import('@remotion/google-fonts/Nunito');
    case 'Oswald': return import('@remotion/google-fonts/Oswald');
    case 'Pinyon Script': return import('@remotion/google-fonts/PinyonScript');
    case 'Playfair Display': return import('@remotion/google-fonts/PlayfairDisplay');
    case 'Roboto': return import('@remotion/google-fonts/Roboto');
    case 'Sora': return import('@remotion/google-fonts/Sora');
    case 'Space Mono': return import('@remotion/google-fonts/SpaceMono');
    case 'Special Elite': return import('@remotion/google-fonts/SpecialElite');
    case 'Unbounded': return import('@remotion/google-fonts/Unbounded');
    case 'VT323': return import('@remotion/google-fonts/VT323');
    case 'ZCOOL QingKe HuangYou': return import('@remotion/google-fonts/ZCOOLQingKeHuangYou');
    default:
      throw new Error(`font loader unavailable: ${family}`);
  }
}

/** Beside the render bundle of a server without internet: scripts/sync-google-fonts.mjs. */
const PROVIDED = '/fonts/google/';
let providedFonts: Promise<Map<string, string>> | undefined;

/** The address at Google → the one here, of every file that was provided. */
async function readProvidedFonts(): Promise<Map<string, string>> {
  // The editors have none, and need not ask.
  if (!getRemotionEnvironment().isRendering) return new Map();
  const response = await fetch(`${PROVIDED}SHA256SUMS`);
  if (!response.ok) return new Map();
  const lines = (await response.text()).matchAll(/^\w+  (.+)$/gm);
  return new Map(Array.from(lines, ([, name]) => [`https://fonts.gstatic.com/s/${name}`, PROVIDED + name]));
}

async function loadGoogleFace(family: string): Promise<void> {
  const [{ getInfo }, provided] = await Promise.all([googleFont(family), providedFonts ??= readProvidedFonts()]);
  const info = JSON.parse(JSON.stringify(getInfo()), (_, value) => provided.get(value) ?? value) as FontInfo;
  info.fontFamily = family; // Remotion registers VT323 under another name, which no project uses.
  const ignoreTooManyRequestsWarning = provided.size > 0 || family === 'Roboto';
  await loadFontFromInfo(info, undefined, { ignoreTooManyRequestsWarning }).waitUntilDone();
}

const fontPromises = new Map<string, Promise<void>>();

/** Load one referenced face and resolve only after browser/headless readiness. */
export function ensureFont(family: string, _fontWeight = 400): Promise<void> {
  if (isGenericFontFamily(family)) return Promise.resolve();
  const canonical = resolveCanonicalFamily(family);
  if (!canonical) return Promise.resolve();
  if (findLocalFont(canonical)) return ensureLocalFont(canonical);
  const metadata = GOOGLE_FONT_CATALOG.find((entry) => entry.family === canonical);
  if (!metadata) return Promise.resolve();

  const faceKey = canonical;
  const cached = fontPromises.get(faceKey);
  if (cached) return cached;
  const promise = loadGoogleFace(canonical)
    .catch((error: unknown) => {
      fontPromises.delete(faceKey);
      // The browser says only "Failed to fetch", and that is all a client of the render would hear.
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `The font "${canonical}" could not be loaded from Google Fonts (${reason}). `
          + 'Without internet access, use one that comes with the app, such as "Noto Sans SC".',
        { cause: error },
      );
    });
  fontPromises.set(faceKey, promise);
  return promise;
}

let runtimeReady = false;

/** Register bundled CJK FontFaces without downloading their bytes. */
export function loadProjectFonts(): void {
  if (runtimeReady) return;
  runtimeReady = true;
  try {
    registerLocalFonts();
  } catch {
    // Registration is opportunistic; explicit ensureFont() remains fail-closed.
  }
}
