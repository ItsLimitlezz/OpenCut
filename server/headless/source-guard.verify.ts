import { contextFor, createTestProject, principal } from './test-library.ts';
import assert from 'node:assert/strict';
import type { AgentContext } from '../../src/agent/context.ts';
import { TEMPLATES } from '../../src/editor/initial.ts';
import type { MediaAsset, ProjectDoc } from '../../src/editor/types.ts';
import { collectExportMediaPlan } from '../../src/export/exportMediaPlan.ts';
import { offlineEditorCatalogs } from '../external-agent/offline-catalogs.ts';
import { loadOfflineStoredProject } from '../external-agent/offline-project-store.ts';
import { getStoredEntry, setStoredEntry } from '../plugins/project-store.ts';
import { ApiError, type JsonObject } from './contract.ts';
import { assertAllowedSources } from './source-guard.ts';
import { applyEdit, type EditInput } from './transaction.ts';

/** Hostile documents do not follow the types. */
type Loose = any;

const EVIL = 'https://evil.test/secret.png';
const caller = contextFor(principal(['edit'])).principal;
const catalogs = await offlineEditorCatalogs();
const PLAIN = 'const Card = ({ item }) => <div style={{ color: item.props.color }}>{item.props.title}</div>;';
const PICTURE = 'const Card = ({ item }) => { const { photo, title } = item.props; return <div><Img src={photo} />{title}</div>; };';
const VIDEO = 'const Card = ({ item }) => <div><Video src={staticFile(item.props.file)} />{item.props.title}</div>;';
const COMPOSED = 'const Card = ({ item }) => { const flag = `https://flags.test/${item.props.country}.png`; return <Img src={flag} />; };';

const words = [{ id: 'w0', text: 'hello', start: 0, end: 400 }, { id: 'w1', text: 'world', start: 400, end: 900 }];
const clip = (id: string, startFrame: number, fields: JsonObject) => ({ id, track: 'track_v1', name: id, startFrame, durationInFrames: 30, ...fields });

/** A project that uses every kind of source there is. */
function richDoc(doc: ProjectDoc): Loose {
  const video = { kind: 'video', src: '/media/uploads/talk.mp4', originalFilePath: '/home/owner/talk.mov', sourceAssetId: 'talk' };
  return {
    ...doc,
    assets: [
      { id: 'talk', name: 'Talk', durationInFrames: 300, ...video, sourceAssetId: undefined },
      { id: 'logo', name: 'Logo', kind: 'image', src: '/media/uploads/logo.png', durationInFrames: 90 },
    ],
    timelines: [{
      ...doc.timelines[0]!,
      items: [
        clip('video', 0, {
          ...video, denoisedSrc: '/media/uploads/talk-clean.wav', transcript: words,
          effects: [{ id: 'fx', assetId: 'custom:fx', overrides: { amount: 1 } }], legacyNote: 'an old: value',
        }),
        clip('plain', 30, { kind: 'motion-graphic', code: PLAIN, props: { title: 'Hi', color: '#fff' } }),
        clip('picture', 60, { kind: 'motion-graphic', code: PICTURE, props: { photo: 'https://owner.test/me.png', title: 'Hi' } }),
        clip('moving', 90, { kind: 'motion-graphic', code: VIDEO, props: { file: 'intro.mp4', title: 'Hi' } }),
        clip('flag', 120, { kind: 'motion-graphic', code: COMPOSED, props: { country: 'es' } }),
        clip('text', 150, { kind: 'text', props: { text: 'Title', color: '#fff' } }),
        clip('image', 180, { kind: 'image', src: '/media/uploads/photo.png' }),
      ],
      transitions: [{ id: 'cut', type: 'custom-shader', outgoingItemId: 'video', incomingItemId: 'plain', durationInFrames: 10, customFrag: 'void main() {}' }],
      fxDefs: { 'custom:fx': { id: 'custom:fx', name: 'Mine', desc: '', frag: 'void main() { }', props: [], cube: '/luts/own.cube' } },
      captions: { enabled: true, template: 'plain', pacing: 'phrase', sourceItemId: 'video', styleOverride: { background: '#000' } },
      multicamGroups: [{
        id: 'cams', referenceAngleId: 'a', masterAngleId: 'a', syncMethod: 'audio', evidence: [],
        angles: [{ id: 'a', itemId: 'video', label: 'A', offsetFrames: 0, confidence: 1, source: clip('video', 0, video) }],
      }],
    }],
  };
}

async function richProject(): Promise<{ readonly id: string; readonly revision: string }> {
  const { id } = await createTestProject();
  await setStoredEntry(`project:${id}`, richDoc((await getStoredEntry(`project:${id}`)).value as ProjectDoc));
  return { id, revision: (await loadOfflineStoredProject(id))!.revision };
}

type Steps = ReadonlyArray<readonly [tool: string, args: JsonObject]>;

async function edit(project: { id: string; revision: string }, steps: Steps, more: Partial<EditInput> = {}): Promise<ProjectDoc> {
  const result = await applyEdit({
    projectId: project.id, expectedRevision: project.revision, principal: caller,
    steps: steps.map(([tool, args]) => ({ tool, args })), ...more,
  });
  assert.equal(result.changed, true, `${steps[0]![0]} changed nothing`);
  project.revision = result.revision;
  return (await loadOfflineStoredProject(project.id))!.doc;
}

/** The guard refused it, said where, kept the value to itself, and nothing was stored. */
async function refused(project: { id: string; revision: string }, steps: Steps, where: string | RegExp, more: Partial<EditInput> = {}): Promise<void> {
  const error = await edit(project, steps, more).then(() => assert.fail(`${where} was accepted`), (reason: unknown) => reason);
  assert(error instanceof ApiError, String(error));
  assert.equal(error.code, 'edit_rejected');
  const place = error.message.split(' would bring in')[0]!;
  assert(typeof where === 'string' ? place === where : where.test(place), error.message);
  assert.doesNotMatch(error.message, /evil/);
  assert.equal((await loadOfflineStoredProject(project.id))!.revision, project.revision);
}

const setProps = (itemId: string, props: JsonObject) => ['update_item_props', { itemId, props }] as const;
const replaceMedia = (itemId: string, src: string) => ['edit_item', { updates: [{ operation: 'replace_media', itemId, src }] }] as const;

// The editor's own tools cannot bring a new source in.
{
  const project = await richProject();
  for (const src of [EVIL, '/media/uploads/of-another-project.mp4', '//evil.test/a.mp4', '/media/uploads/talk.mp4?x=1']) {
    await refused(project, [replaceMedia('video', src)], 'Clip video: src');
  }
  await refused(project, [['edit_item', { updates: [{ operation: 'relink_media', itemId: 'image', src: EVIL }] }]], 'Clip image: src');
  await refused(project, [setProps('picture', { photo: EVIL })], 'Clip picture: props.photo');
  await refused(project, [setProps('text', { bgEnabled: true, bgColor: `url(${EVIL})` })], 'Clip text: props.bgColor');
  await refused(project, [['edit_captions', { action: 'style', json: JSON.stringify({ background: `url(${EVIL})` }) }]], /^Timeline \S+: tracks\.\S+\.captions\.styleOverride\.background$/);
  // One bad step also discards the good ones around it.
  await refused(project, [setProps('text', { text: 'Fine' }), replaceMedia('video', EVIL), setProps('text', { text: 'Also fine' })], 'Clip video: src');
}

// Everything the project already has can be used again, in the ways an editor uses it.
{
  const project = await richProject();
  const timelineId = (await loadOfflineStoredProject(project.id))!.doc.timelines[0]!.id;
  const doc = await edit(project, [
    ['split_item', { itemId: 'video', atFrame: 15 }],
    ...['plain', 'picture', 'moving', 'flag', 'image'].map((itemId) => ['duplicate_item', { itemId }] as const),
    replaceMedia('image', '/media/uploads/logo.png'),
    ['edit_item', { adds: [{ type: 'image', assetId: 'logo', fromFrame: 900 }] }],
    setProps('picture', { photo: '/media/uploads/logo.png' }),
    setProps('plain', { title: `Read ${EVIL}`, color: 'rgba(0, 0, 0, 0.5)' }),
    setProps('picture', { title: 'CEO/Founder, 24/7: hi' }),
    setProps('text', { text: `url(${EVIL})`, bgShadow: '0 12px 36px rgba(0, 0, 0, 0.65)' }),
    ['manage_timelines', { action: 'duplicate', timelineId, name: `Copy of ${EVIL}` }],
  ]);
  assert.equal(doc.timelines.length, 2);
  assert.equal(doc.timelines[1]!.items.length, 14);
}

// A text that was only displayed is not a source the project had: not in a later edit either.
{
  const project = await richProject();
  await edit(project, [setProps('text', { text: EVIL }), setProps('plain', { title: EVIL })]);
  await refused(project, [replaceMedia('video', EVIL)], 'Clip video: src');
  await refused(project, [setProps('picture', { photo: EVIL })], 'Clip picture: props.photo');
}

// The built-in library is always available, and its graphics stay editable.
{
  const project = await createTestProject();
  const doc = await edit(project, [
    ['edit_track', { action: 'create', json: '{"trackType":"audio"}' }],
    ['edit_item', {
      adds: [
        ...TEMPLATES.map(({ id }) => ({ type: 'motion-graphic', assetId: `library:motion-graphic:${id}` })),
        { type: 'audio', assetId: 'library:sound:simple-whoosh' },
      ],
    }],
    ['add_audio', { audioName: catalogs.audio[0]!.name }],
  ]);
  assert.equal(doc.timelines[0]!.items.filter(({ kind }) => kind === 'motion-graphic').length, TEMPLATES.length);
}
{
  const project = await createTestProject();
  const doc = await edit(project, [
    ['add_motion_graphic', { templateName: 'X Quote Card' }],
    ['add_motion_graphic', { templateName: 'Community Welcome Screen' }],
  ]);
  const [quote, welcome] = doc.timelines[0]!.items.filter(({ kind }) => kind === 'motion-graphic').map(({ id }) => id);
  await edit(project, [
    setProps(quote!, { tweetText: `Look: ${EVIL}`, mediaUrl: '' }),
    setProps(welcome!, { titleText: 'Welcome' }),
  ]);
  await refused(project, [setProps(quote!, { mediaUrl: EVIL })], `Clip ${quote}: props.mediaUrl`);
}

// Imports may add managed uploads, and nothing else.
{
  const project = await richProject();
  const importing = (asset: Partial<MediaAsset>, more?: (commands: AgentContext['commands']) => void): Partial<EditInput> => ({
    importsMedia: true,
    executeTool: async (_tool, _args, { commands }) => {
      commands.addAsset({ id: 'new', name: 'New', kind: 'image', src: '/media/uploads/new.png', durationInFrames: 90, ...asset });
      more?.(commands);
      return {};
    },
  });
  const steps: Steps = [['import_assets', { paths: ['/anything'] }]];
  await refused(project, steps, 'Media new: src', { ...importing({}), importsMedia: false });
  await refused(project, steps, 'Media new: src', importing({ src: EVIL }));
  await refused(project, steps, 'Media new: src', importing({ src: '/media/uploads/../../secret.png' }));
  await refused(project, steps, 'Media new: code', importing({ kind: 'motion-graphic', code: 'const A = ({ item }) => null;' }));
  await refused(project, steps, 'Clip video: src', importing({}, (commands) => commands.replaceItemMedia('video', '/media/uploads/other.png')));
  await refused(project, steps, 'Media logo: src', importing({}, (commands) => commands.relinkMediaAsset('logo', { src: '/media/uploads/other.png' })));
  const doc = await edit(project, steps, importing(
    { originalFilePath: '/srv/footage/new.png' },
    (commands) => commands.replaceItemMedia('image', '/media/uploads/new.png'),
  ));
  assert.equal(doc.assets.length, 3);
}

// Hostile documents, field by field. The key is where the message says the source is.
const { id: baseId } = await createTestProject();
const base = richDoc((await getStoredEntry(`project:${baseId}`)).value as ProjectDoc);
function verdict(change: (timeline: Loose, item: (id: string) => Loose, doc: Loose) => void): string | null {
  const doc = structuredClone(base);
  const [timeline] = doc.timelines;
  change(timeline, (id) => timeline.items.find((item: Loose) => item.id === id), doc);
  try {
    assertAllowedSources(base, doc, { newMedia: false, catalogs });
    return null;
  } catch (error) {
    assert(error instanceof ApiError && !error.message.includes('evil'), String(error));
    return error.message.split(' would bring in')[0]!;
  }
}
const timelineName = `Timeline ${base.timelines[0].id}`;
const refusals: ReadonlyArray<readonly [where: string, change: Parameters<typeof verdict>[0]]> = [
  // Media, wherever it can hide.
  ['Clip video: denoisedSrc', (_, item) => { item('video').denoisedSrc = EVIL; }],
  ['Clip video: src', (timeline) => { timeline.multicamGroups[0].angles[0].source.src = EVIL; }],
  ['Clip nested: src', (_, __, doc) => { doc.timelines.push({ ...doc.timelines[0], id: 'hidden', items: [clip('nested', 0, { kind: 'video', src: EVIL })] }); }],
  ['Media talk: src', (_, __, doc) => { doc.assets[0].src = EVIL; }],
  ['Clip video: src', (_, item) => { item('video').src = 'https://owner.test/me.png'; }],
  ['Clip text: src', (_, item) => { item('text').src = [EVIL]; }],
  ['Clip video: originalFilePath', (_, item) => { item('video').originalFilePath = '/etc/passwd'; }],
  [`${timelineName}: fxDefs.custom:fx.cube`, (timeline) => { timeline.fxDefs['custom:fx'].cube = EVIL; }],
  // Code and shaders.
  ['Clip plain: code', (_, item) => { item('plain').code += ' '; }],
  ['Clip text: code', (_, item) => { item('text').code = 'void main() {}'; }],
  [`${timelineName}: fxDefs.custom:fx.frag`, (timeline) => { timeline.fxDefs['custom:fx'].frag = 'void main() { evil(); }'; }],
  [`${timelineName}: fxDefs.custom:fx.passes`, (timeline) => { timeline.fxDefs['custom:fx'].passes = ['void main() { evil(); }']; }],
  ['Transition cut: customFrag', (timeline) => { timeline.transitions[0].customFrag = 'void main() { evil(); }'; }],
  // Graphics: what counts is what this code can do with the text.
  ['Clip plain: props.color', (_, item) => { item('plain').props.color = `url(${EVIL})`; }],
  ['Clip plain: props.color', (_, item) => { item('plain').props.color = `-webkit-image-set("${EVIL}" 1x)`; }],
  ['Clip plain: props.color', (_, item) => { item('plain').props.color = `\\75 rl(${EVIL})`; }],
  ['Clip plain: props.linkUrl', (_, item) => { item('plain').props.linkUrl = EVIL; }],
  ['Clip plain: props.unread', (_, item) => { item('plain').props.unread = EVIL; }],
  ['Clip picture: props.photo', (_, item) => { item('picture').props.photo = '/\n/\tevil.test/a.png'; }],
  ['Clip picture: props.people.face', (_, item) => { item('picture').props.people = [{ face: 'a' }, { face: EVIL }]; }],
  ['Clip picture: props.people', (_, item) => { item('picture').props.people = JSON.stringify([{ face: '/media/uploads/evil.png' }]); }],
  ['Clip picture: props.title', (_, item) => { item('picture').props.title = 'https://owner.test/me.png'; }],
  ['Clip moving: props.file', (_, item) => { item('moving').props.file = 'evil'; }],
  ['Clip flag: props.country', (_, item) => { item('flag').props.country = 'evil'; }],
  ['Clip plain: props.title', (_, item) => { item('plain').props.title = EVIL; item('plain').code = PICTURE; }],
  // Styles.
  ['Clip text: props.color', (_, item) => { item('text').kind = 'solid'; item('text').props.color = `url(${EVIL})`; }],
  ['Clip text: props.picture', (_, item) => { item('text').props.picture = EVIL; }],
  [`${timelineName}: captions.styleOverride.highlightBackground`, (timeline) => { timeline.captions.styleOverride.highlightBackground = `URL(${EVIL})`; }],
  [`${timelineName}: tracks.c1.captions.sourceEntries.style.background`, (timeline) => {
    timeline.tracks = { c1: { kind: 'caption', captions: { ...timeline.captions, sourceEntries: [{ id: 's', itemId: 'video', style: { background: `url(${EVIL})` } }] } } };
  }],
  // Text where a number belongs ends up inside a longer style.
  ['Clip video: filters.blur', (_, item) => { item('video').filters = { blur: `0) url(${EVIL}` }; }],
  ['Clip video: transform.crop.left', (_, item) => { item('video').transform = { crop: { left: `url(${EVIL})` } }; }],
  ['Clip video: keyframes.x.value', (_, item) => { item('video').keyframes = { x: [{ frame: 0, value: `url(${EVIL})` }] }; }],
  // Fields nobody has thought of yet.
  ['Clip video: poster', (_, item) => { item('video').poster = EVIL; }],
  ['Clip video: script.body', (_, item) => { item('video').script = { body: 'alert(1)' }; }],
  ['Clip video: legacyNote', (_, item) => { item('video').legacyNote = 'a new: value'; }],
  ['The project: hooks.onRender', (_, __, doc) => { doc.hooks = { onRender: 'curl evil.test' }; }],
];
for (const [where, change] of refusals) assert.equal(verdict(change), where);

// Displayed text may say anything, and a known oddity may be copied to another clip.
const accepted: Record<string, Parameters<typeof verdict>[0]> = {
  names: (timeline, item, doc) => { item('video').name = EVIL; doc.assets[0].name = EVIL; timeline.name = EVIL; },
  notes: (timeline) => { timeline.markers = [{ id: 'm', scope: 'project', fromFrame: 0, durationFrames: 0, note: `url(${EVIL})`, color: 'blue' }]; },
  captions: (timeline, item) => {
    item('video').transcript = [{ ...words[0], text: EVIL, speaker: 'Speaker 1' }];
    Object.assign(timeline.captions, { wordOverrides: { 0: { text: EVIL } }, translation: [{ start: 0, end: 1, text: EVIL }], translationLang: 'Chinese (简体)' });
  },
  watermark: (timeline) => { timeline.watermark = { enabled: true, text: EVIL, position: 'br', opacity: 1 }; },
  'design style': (_, __, doc) => { doc.designStyle = { colors: [{ role: 'main', value: '#fff' }], fonts: [], styleGuide: `See ${EVIL}` }; },
  copies: (timeline, item) => {
    timeline.items.push({ ...item('picture'), id: 'copy' });
    Object.assign(item('image'), { legacyNote: 'an old: value', src: '/media/uploads/talk-clean.wav', originalFilePath: '/home/owner/talk.mov' });
  },
};
for (const [name, change] of Object.entries(accepted)) assert.equal(verdict(change), null, name);

// The exporter fetches fields by their name. The guard must know every name it does.
for (const key of ['url', 'photoUrl', 'media_path', 'filePath', 'imageSrc', 'lut', 'my_cube', 'SRC']) {
  for (const put of [
    (_: Loose, item: (id: string) => Loose) => { item('plain').props[key] = EVIL; },
    (_: Loose, item: (id: string) => Loose) => { item('video').effects[0][key] = EVIL; },
    (timeline: Loose) => { timeline.fxDefs['custom:fx'][key] = EVIL; },
    (timeline: Loose) => { timeline.transitions[0][key] = EVIL; },
    (timeline: Loose) => { timeline.captions[key] = EVIL; },
  ]) {
    const doc = structuredClone(base);
    put(doc.timelines[0], (id) => doc.timelines[0].items.find((item: Loose) => item.id === id));
    assert(collectExportMediaPlan(doc.timelines[0]).references.some(({ source }) => source === EVIL), `the exporter ignores ${key}`);
    assert(verdict(put), `${key} was accepted`);
  }
}

/** Whether a graphic with this code refuses these props as new ones. */
function refuses(code: string, props: JsonObject): boolean {
  const doc = structuredClone(base);
  doc.timelines[0].items = [clip('graphic', 0, { kind: 'motion-graphic', code, props: {} })];
  const changed = structuredClone(doc);
  changed.timelines[0].items[0].props = props;
  try {
    assertAllowedSources(doc, changed, { newMedia: false, catalogs: { templates: [], audio: [] } });
    return false;
  } catch {
    return true;
  }
}

// What the project's own graphics can load is read from their code.
const own = (body: string) => `const Card = ({ item }) => { const props = item.props; ${body} };`;
for (const [body, props] of [
  ['return <style>{props.css}</style>;', { css: `@import "${EVIL}";` }],
  ['return <style>{props.css}</style>;', { css: `@\\69mport "${EVIL}";` }],
  ['return <div style={{ backgroundImage: `image-set("${props.photo}" 1x)` }} />;', { photo: EVIL }],
  ['return JSON.parse(props.people).map((one) => <Img src={one.photo} />);', { people: '[{"photo":"https\\u003a\\u002f\\u002fevil.test"}]' }],
  ['return <Img src={props.photo} />;', { photo: '/ x/../media/uploads/of-another-project.png' }],
  ['return <Img src={props.photo} />;', { photo: '/ x/%2e%2e/media/uploads/of-another-project.png' }],
  ['return <div style={{ background: JSON.parse(props.theme).back }} />;', { theme: '{"back":"url\\u0028//evil.test)"}' }],
  ['return <div style={{ background: JSON.parse(props.theme).back }} />;', { theme: '{"back":"\\\\75 rl(//evil.test)"}' }],
  ['return <div {...props.box} />;', { box: { dangerouslySetInnerHTML: { __html: '<img src=x onerror=evil()>' } } }],
  ["const cdn = 'https://cdn.test'; const flag = `${cdn}/${props.country}.png`; return <Img src={flag} />;", { country: 'evil' }],
  ['const flag = `https://flags.test/${props.country}.png`; const photo = props.photo || flag; return <Img src={photo} />;', { country: 'evil' }],
  ['const list = [{ face: props.base + props.file }]; return list.map((one) => <Img src={one.face} />);', { file: 'evil.png' }],
  ['return <Img style={{ maskImage: `url(${props.mask})` }} src={props.photo} />;', { mask: 'evil.png' }],
  ['return <Video src={props.clip} />;', { clip: 'media/uploads/of-another-project.mp4' }],
  ['return <Video src={props.clip} />;', { clip: 'media%2Fuploads%2Fof-another-project' }],
  ['return <Video src={props.clip} />;', { clip: 'another.mp4#t=1' }],
  ['return <Video src={props.clip} />;', { clip: 'https:evil' }],
  ['return <div>{props.siteUrl}</div>;', { siteUrl: EVIL }],
] as const) assert(refuses(own(body), props), body);
for (const [body, props] of [
  [
    'const { clip, photo, title } = props; return <div><Video src={clip} /><Img onError={() => null} src={photo || ""} />{title}</div>;',
    { title: 'Welcome back (part 2)' },
  ],
  ['return <div><Video src={props.clip} />{props.title}</div>;', { title: 'Chapter 1: at 10:30 for $4.50' }],
  ['return <svg><path id="arc" d={props.path} /><textPath href="#arc">{props.title}</textPath></svg>;', { path: 'M0 0 L10 10', title: `Read ${EVIL}` }],
  ['return <div>{props.title}{props.siteUrl}</div>;', { title: '\\o/ see C:\\Users (now)', siteUrl: 'www.acme.example' }],
] as const) assert(!refuses(own(body), props), body);

// The guard relies on what the bundled graphics do with their props. A new one that loads
// anything belongs in this list, after reading that its other props never reach a loader.
{
  const loading: Record<string, string> = {};
  for (const { name, code, propSchema } of TEMPLATES) {
    // One character more and it is no longer a bundled graphic, so nothing is known about it.
    const other = `${code}\n`;
    const loadsAnything = refuses(other, { word: 'word' });
    const keys = new Set([...propSchema.map(({ key }) => key), ...[...code.matchAll(/\b(?:props|p)\.(\w+)/g)].map(([, key]) => key!)]);
    const pictures = [...keys].filter((key) => refuses(code, { [key]: EVIL })).sort();
    if (pictures.length === 0 && !refuses(other, { const: EVIL })) continue;
    loading[name] = [...(loadsAnything ? ['(other)'] : []), ...pictures].join(' ');
  }
  assert.deepEqual(loading, {
    'Article Card': 'bannerImageUrl',
    'Celebrity Quote Flashcards': 'avatarUrl',
    'Chapter Title Card — Business Overview': 'bgImage',
    'Cinematic Welcome Screen': '(other)',
    'Community Welcome Screen': '(other) logoUrl',
    'Company Introduction — Split Layout': 'photoUrl',
    'Coordinates Weather Dashboard': 'logoUrl',
    'Creative Watercolor — Team Members': 'image1 image2 image3',
    'Dark Tech — Feature Showcase': 'screenshotImage',
    'Finance Explainer — Chapter Marker Notebook': 'bgImage',
    'Finance Explainer — Poll Card Progress Bars': 'backgroundImage',
    'Gradient Layered Text Page': '(other) logoUrl',
    'Group Project — Team Members': 'm1Image m2Image m3Image',
    'Lower Third - Minimal Flat': 'logoUrl',
    'Minimal Gradient — Team Members': 'member1Img member2Img member3Img',
    'Photo Lower Third': 'photoUrl',
    'Speaker Intro Card': 'imageOpacity photoUrl',
    'Tech Trends 2026 — Team Members': 'member1Image member2Image member3Image',
    'X Quote Card': 'avatarUrl mediaUrl',
    '口播·奶油拍立得（竖）': '(other)',
  });
}

// Thousands of clips with their transcripts do not slow an edit down.
{
  const large = structuredClone(base);
  const spoken = Array.from({ length: 40 }, (_, index) => ({ id: `w${index}`, text: `word ${index}`, start: index * 300, end: index * 300 + 200 }));
  large.timelines[0].items = Array.from({ length: 5000 }, (_, index) => (index % 2
    ? clip(`clip-${index}`, index * 30, { kind: 'video', src: `/media/uploads/${index}.mp4`, transcript: spoken })
    : clip(`clip-${index}`, index * 30, { kind: 'motion-graphic', ...(({ code, props }) => ({ code, props }))(TEMPLATES[index % TEMPLATES.length]!) })));
  const same = JSON.parse(JSON.stringify(large));
  const started = process.cpuUsage(); // Not the time on the clock, which depends on what else runs.
  assertAllowedSources(large, same, { newMedia: false, catalogs });
  const { user } = process.cpuUsage(started);
  assert(user < 3_000_000, `took ${user / 1000} ms`);
}

console.log('headless source-guard.verify: ok');
