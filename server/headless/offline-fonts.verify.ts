// The renderer without internet, as in the container: has it the fonts of everything that ships with
// the product, are they the real ones, and does it still say so when a font is not there?
import { contextFor, createTestProject, refused, TEST_ROOT } from './test-library.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureBrowser } from '@remotion/renderer';
import sharp from 'sharp';
import { CAPTION_STYLES } from '../../src/captions/styles.ts';
import type { CaptionsData } from '../../src/captions/types.ts';
import { TEMPLATES } from '../../src/editor/initial.ts';
import type { ProjectDoc, Timeline, TimelineItem } from '../../src/editor/types.ts';
import { GOOGLE_FONT_CATALOG } from '../../src/fonts/googleFontCatalog.ts';
import { ffmpegBin } from '../media-binaries.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { openArtifact } from './artifacts.ts';
import { OPERATOR, type JsonObject, type ResultImage } from './contract.ts';
import { createDispatcher } from './dispatch.ts';
import { OPERATIONS } from './registry.ts';
// @ts-expect-error — plain .mjs render pipeline has no .d.ts
import { disposeServeBundle, getServeUrl } from '../../remotion/serve-bundle.mjs';
// @ts-expect-error — plain .mjs script has no .d.ts
import { fontFiles, installFonts } from '../../scripts/sync-google-fonts.mjs';

const dispatcher = createDispatcher(OPERATIONS);
const call = (name: string, args: JsonObject) => dispatcher.dispatch(name, args, contextFor(OPERATOR)) as Promise<Record<string, any>>;
const look = async (projectId: string, frames: number[]) => (
  (await call('render_frames', { projectId, frames, longEdge: 1024 })).images as ResultImage[]
).map(({ data }) => Buffer.from(data, 'base64'));

// --- What is pinned is what the renderer asks for ------------------------------------------------

const sums = readFileSync(new URL('../../scripts/google-fonts.sha256', import.meta.url), 'utf8');
const files: string[] = await fontFiles();
assert.deepEqual(sums.trim().split('\n').map((line) => line.split('  ')[1]), files,
  'Fonts or their versions have changed. Run node scripts/sync-google-fonts.mjs --pin and update assets/fonts/LICENSES.md.');

/** The regular Latin file of every font that is provided. */
const regular = new Map<string, string>();
for (const { family } of GOOGLE_FONT_CATALOG) {
  const { getInfo } = await import(`@remotion/google-fonts/${family.replaceAll(' ', '')}`);
  const file = getInfo().fonts.normal['400'].latin?.slice('https://fonts.gstatic.com/s/'.length);
  if (files.includes(file)) regular.set(family, file);
}
const shipped = JSON.stringify([CAPTION_STYLES, TEMPLATES]);
for (const { family } of GOOGLE_FONT_CATALOG) {
  // Some templates name a font only in a constant, so this looks for the bare name.
  if (new RegExp(`\\b${family}\\b`).test(shipped)) assert(regular.has(family), `"${family}" ships with the product, but not its files`);
}

// --- Projects ------------------------------------------------------------------------------------

const SIZE = { width: 960, height: 1024 };
const graphic = (id: string, startFrame: number, code: string, props: JsonObject = {}): TimelineItem => ({
  id, name: id, kind: 'motion-graphic', track: 'track_v1', startFrame, durationInFrames: 30, templateId: id, code, props, ...SIZE,
});
async function project(name: string, items: TimelineItem[], captions: Array<Partial<CaptionsData>>): Promise<string> {
  const { id } = await createTestProject(name, 0);
  const key = `project:${id}`;
  const doc = (await getStoredEntry(key)).value as ProjectDoc;
  const lanes = captions.map((own, index) => [`track_c${index}`, {
    kind: 'caption', captions: { enabled: true, template: 'plain', pacing: 'phrase', ...own },
  }] as const);
  const timeline = {
    ...doc.timelines[0]!, ...SIZE, fps: 30, items,
    trackOrder: [...lanes.map(([lane]) => lane), 'track_v1'],
    tracks: { ...Object.fromEntries(lanes), track_v1: { kind: 'video' } },
  } as Timeline;
  await setStoredEntry(key, { ...doc, timelines: [timeline] });
  return id;
}

/** How far the pixels of two pictures are apart on average, from 0 to 255. */
async function difference(one: Buffer, other: Buffer): Promise<number> {
  const [a, b] = await Promise.all([one, other].map((image) => sharp(image).greyscale().raw().toBuffer()));
  return a!.reduce((sum, value, index) => sum + Math.abs(value - b![index]!), 0) / a!.length;
}

try {
  const bundle: string = await getServeUrl();
  const provided = join(bundle, 'fonts/google');
  await installFonts(sums, provided);
  const chrome = await ensureBrowser() as { readonly path: string };
  process.env.CC_BROWSER_EXECUTABLE = join(TEST_ROOT, 'offline-chrome');
  writeFileSync(process.env.CC_BROWSER_EXECUTABLE,
    `#!/bin/sh\nexec '${chrome.path}' --host-resolver-rules='MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1' "$@"\n`, { mode: 0o700 });

  // --- One timeline loads the fonts of all its clips and captions, or refuses to be drawn ----------

  const words = [{ text: 'Hamburg', start: 0, end: 900 }];
  const everything = await project(
    'Everything',
    TEMPLATES.map(({ name, code, props }, index) => ({ ...graphic(`${index} ${name}`, index * 30, code, props) })),
    CAPTION_STYLES.map(({ id }) => ({ template: id, words })),
  );
  assert.equal((await look(everything, [15])).length, 1);

  // --- Each font is the real one -------------------------------------------------------------------

  // A twin comes straight from the pinned file, and a name that nobody has gives the fallback.
  const families = [...regular];
  const twins = families.map(([, file], index) => (
    `@font-face{font-family:"Twin ${index}";src:url(data:font/woff2;base64,${readFileSync(join(provided, file)).toString('base64')})}`
  )).join('');
  const ROW = 36;
  const samples = await project('Samples', [graphic('samples', 0, `const Samples = ({ item }) => <AbsoluteFill style={{ background: '#fff' }}>
    <style>{item.props.css}</style>
    {item.props.rows.map((family, row) => [family, 'Twin ' + row, 'Nobody Has This'].map((name, column) => (
      <div key={row + '-' + column} style={{ position: 'absolute', left: column * 320, top: row * ${ROW}, width: 320, height: ${ROW},
        overflow: 'hidden', whiteSpace: 'nowrap', fontSize: 26, lineHeight: '${ROW}px', fontFamily: JSON.stringify(name) + ', sans-serif' }}>
        Hamburgefonstiv 0123
      </div>
    )))}
  </AbsoluteFill>;`, { css: twins, rows: families.map(([family]) => family), fontFamily: families.map(([family]) => family).join() })], []);
  const [sheet] = await look(samples, [0]);
  const cell = (row: number, column: number) => sharp(sheet).extract({ left: column * 320, top: row * ROW, width: 320, height: ROW }).toBuffer();
  for (const [row, [family]] of families.entries()) {
    const [own, twin, fallback] = await Promise.all([0, 1, 2].map((column) => cell(row, column)));
    assert(await difference(own!, twin!) < 1, `${family} is not drawn with its own file`);
    assert(await difference(own!, fallback!) > 4, `${family} looks like the fallback`);
  }

  // --- Captions, in Latin and in Chinese, and in the process that exports ----------------------------

  const smiley = readFileSync(new URL('../../assets/fonts/smiley-sans/SmileySans-Oblique.woff2', import.meta.url));
  const google = (family: string) => readFileSync(join(provided, regular.get(family)!));
  for (const [template, text, font, weight] of [
    ['bubble-pop', 'Hamburg', google('Bangers'), '400'],
    ['bold-outline', 'Hamburg', google('Inter Tight'), '100 900'], // The style is extra bold.
    ['deyi-card', '离线字幕渲染', smiley, '400'],
  ] as const) {
    const css = `@font-face{font-family:Twin;font-weight:${weight};src:url(data:font/woff2;base64,${font.toString('base64')})}`;
    const [own, twin, fallback] = await Promise.all([undefined, 'Twin', 'Nobody Has This'].map(async (fontFamily) => {
      const id = await project(template, [graphic('font', 0, `const Font = ({ item }) => <AbsoluteFill style={{ background: '#000' }}>
        <style>{item.props.css}</style><span style={{ fontFamily: 'Twin' }}>{item.props.text}</span>
      </AbsoluteFill>;`, { css, text })], [{ template, words: [{ ...words[0]!, text }], styleOverride: { fontSize: 0.1, ...(fontFamily ? { fontFamily } : {}) } }]);
      return { id, picture: (await look(id, [15]))[0]! };
    }));
    assert(await difference(own!.picture, twin!.picture) < 0.1, `the caption style ${template} is not drawn with its own font`);
    const apart = await difference(own!.picture, fallback!.picture);
    assert(apart > 1, `the caption style ${template} looks like the fallback`);

    const { job: { id: jobId } } = await call('start_export', { projectId: own!.id });
    let { job } = await call('get_job', { projectId: own!.id, jobId, waitSeconds: 55 });
    while (['queued', 'running'].includes(job.status)) ({ job } = await call('get_job', { projectId: own!.id, jobId, waitSeconds: 55 }));
    assert.equal(job.status, 'completed', JSON.stringify(job.error));
    const exported = execFileSync(ffmpegBin(), ['-v', 'error', '-i', (await openArtifact(own!.id, job.artifactId)).path,
      '-vf', "select='eq(n,15)'", '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-']);
    assert(await difference(own!.picture, exported) < apart / 3, `an export of ${template} does not look like its still`);
  }

  // --- Any other font of Google's says what to do ----------------------------------------------------

  const other = await project('Other', [graphic('title', 0, 'const Title = ({ item }) => <b>{item.props.fontFamily}</b>;', { fontFamily: 'LXGW WenKai TC' })], []);
  await refused(look(other, [0]), 'export_rejected', /font "LXGW WenKai TC" could not be loaded .* such as "Noto Sans SC"/);
} finally {
  await disposeServeBundle();
}
console.log('headless offline-fonts.verify: ok');
