// Keeps a remote edit from making the renderer or the exporter open a file, fetch an
// address or run code that the project did not already use. Every text in the document
// has a place, and a text that could do harm there must have been in such a place before.
import { SOUND_EFFECTS, soundEffectSrc } from '../../src/audio/soundLibrary.ts';
import { TEMPLATES } from '../../src/editor/initial.ts';
import type { ProjectDoc } from '../../src/editor/types.ts';
import { collectExportMediaPlan } from '../../src/export/exportMediaPlan.ts';
import type { OfflineEditorCatalogs } from '../external-agent/offline-catalogs.ts';
import { uploadNameOfSource } from '../media-dir.ts';
import { ApiError } from './contract.ts';

interface Place {
  readonly name: string;
  /** Whether this text could open, fetch or run something here. */
  readonly risky: (text: string, key: string) => boolean;
  /** A text is only known in the same field, not in all places of this name. */
  readonly byField?: boolean;
}

interface Finding {
  readonly place: Place;
  readonly text: string;
  /** The clip, media or other thing it belongs to. */
  readonly owner: string;
  readonly field: string;
}

// An address on its own or inside other text, because a graphic may take its text apart.
const ADDRESS = /(?:https?|blob|data|file):\S|(?:^|[\s"'`,;|:=([{<>])\.{0,2}[\\/]\S|\.\.[\\/]|%2e/i;
// JSON and CSS can write any character as a backslash and its number, also one inside the other.
const ESCAPE = /\\(?:u([\da-f]{4})|([\da-f]{1,6})\s?|(.))/gi;
const character = (_: string, json?: string, css?: string, char?: string) => char ?? String.fromCharCode(parseInt(json ?? css!, 16));
const unescaped = (text: string) => text.replace(ESCAPE, character).replace(ESCAPE, character);
// Browsers drop tabs and line breaks from an address.
const hasAddress = (text: string) => ADDRESS.test(text) || ADDRESS.test(unescaped(text).replace(/[\t\n\r]/g, ''));
const fetchesInCss = (text: string) => /(?:url|src|image-set)\(|@import\b/i.test(unescaped(text));

const always = () => true;
const MEDIA: Place = { name: 'media', risky: always };
const CODE: Place = { name: 'code', risky: always };
const SHADER: Place = { name: 'shader', risky: always };
const HOST_PATH: Place = { name: 'host path', risky: always };
const STYLE: Place = { name: 'style', risky: (text) => fetchesInCss(text) || hasAddress(text) };
/** Shown to people or compared with other ids, never opened. */
const TEXT: Place = { name: 'text', risky: () => false };
/** Every field that has no place of its own. A single word cannot open anything there. */
const SETTING: Place = { name: 'setting', risky: (text) => !/^[\w-]*$/.test(text), byField: true };

const FIELDS = new Map<string, Place>([
  ['code', CODE],
  ...['frag', 'passes', 'customFrag'].map((key) => [key, SHADER] as const),
  ['originalFilePath', HOST_PATH],
  ...['style', 'styleOverride'].map((key) => [key, STYLE] as const),
  ...[
    'name', 'label', 'customLabel', 'desc', 'note', 'text', 'speaker', 'sourceFilename', 'sourcePage', 'transcribeError', 'designStyle',
    'lang', 'languageCode', 'translationLang', 'translationFingerprint', 'sourceRevision', 'transcriptSourceRevision',
    'track', 'trackOrder', 'sources', 'wordRef',
  ].map((key) => [key, TEXT] as const),
]);
const ID_FIELD = /^id$|Ids?$/;
// The exporter fetches what such a field holds, wherever it sits: src/export/exportMediaPlan.ts.
const MEDIA_FIELD = /(?:src|url|path)$|(?:^|_)(?:cube|lut)$/i;

const OWNERS = new Map([
  ['assets', 'Media'], ['timelines', 'Timeline'], ['items', 'Clip'], ['source', 'Clip'], ['transitions', 'Transition'],
]);

// What a motion graphic can load with (src/template-host.ts), apart from ids in its own SVG.
const LOADS = /\bImg\b|[<(]\s*(?:Video|Audio|object)\b|\bsrc(?:Set|Doc)?\b|[hH]ref\b(?!=\{?["'`]#)|\b(?:url|image-set)\((?!\s*['"`]?#)|\bstaticFile\b|InnerHTML|@import/;
/** A tag that loads what one value holds, the way the authoring guide asks for. */
const PLAIN_SOURCE = /<(?:Img|Video|Audio)\b((?:=>|[^>]){0,300}?)\bsrc=\{([^{}()+`]+)\}/g;
const COMPOSED_ADDRESS = /['"`](?:https?:|data:|\.{0,2}\/\w)[^'"`$]*(?:\$\{|['"`]\s*\+)/;
/** Video and Audio also load a path without a leading slash. Img does not. */
const PATH = /[\\/]|%[\da-f]{2}|\.\d*[a-z]\w*\s*(?:[?#]|$)/i;
/** Attributes that turn any text into markup or an address when a prop is spread over a tag. */
const MARKUP_FIELD = /^(?:__html|srcDoc|srcSet)$/;
// What the bundled graphics do is known: only their props with such a name become a picture,
// and what they load in other ways is fixed or cannot load further. The verify lists them.
const BUNDLED = new Set(TEMPLATES.map(({ code }) => code));
const PICTURE_PROP = /url$|image|img/i;

const exported = (key: string, text: string) => MEDIA_FIELD.test(key)
  && collectExportMediaPlan({ items: [{ [key]: text }] }).references.length > 0;

/** Whether the code puts together a value that one of its tags loads. */
function buildsSource(code: string): boolean {
  const bare = code.replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
  const names = [...bare.matchAll(PLAIN_SOURCE)].flatMap(([, , source]) => source!.match(/[a-z_]\w*/gi) ?? []);
  return COMPOSED_ADDRESS.test(code)
    || new RegExp(`\\b(?:${names.join('|')})\\s*[:=](?![=>])\\s*[^;,}>\\n]*(?:[\`+]|\\w\\()`).test(bare);
}

function graphicProps(code: string, name: string): Place {
  const bundled = BUNDLED.has(code);
  const loads = LOADS.test(code);
  // Such code may turn any word into an address, so no text is certain to be safe.
  const loadsAnything = loads && !bundled && (LOADS.test(code.replace(PLAIN_SOURCE, '$1')) || buildsSource(code));
  // The code may spread a prop it does not name over a tag.
  const mayOpen = (key: string) => (bundled ? PICTURE_PROP.test(key) : loads || !code.includes(key));
  const isAddress = /<(?:Video|Audio)\b/.test(code) ? (text: string) => PATH.test(text) || hasAddress(text) : hasAddress;
  return {
    name,
    risky: (text, key) => loadsAnything || MARKUP_FIELD.test(key) || fetchesInCss(text)
      || exported(key, text) || (mayOpen(key) && isAddress(text)),
    byField: true,
  };
}

/** Finds every risky text in a document or a part of one. */
function sourceFinder(): (root: object, report: (finding: Finding) => void) => void {
  const graphics = new Map<string, Place>();
  const placeOf = (name: string, parent: Place, { kind, code }: { kind?: unknown; code?: unknown }): Place => {
    if (parent.name.startsWith('graphic')) return parent;
    if (name === 'props' && kind !== undefined) {
      if (kind === 'text' || kind === 'solid') return STYLE;
      const source = typeof code === 'string' ? code : '';
      let place = graphics.get(source);
      if (!place) graphics.set(source, place = graphicProps(source, `graphic ${graphics.size}`));
      return place;
    }
    return FIELDS.get(name) ?? (ID_FIELD.test(name) ? TEXT : MEDIA_FIELD.test(name) ? MEDIA : parent);
  };
  return (root, report) => {
    const visit = (value: unknown, key: string, place: Place, owner: string, path: string): void => {
      if (typeof value === 'string') {
        if (value && place.risky(value, key)) report({ place, text: value, owner, field: path + key });
      } else if (Array.isArray(value)) {
        for (const entry of value) visit(entry, key, place, owner, path);
      } else if (value !== null && typeof value === 'object') {
        let inside = key && `${path}${key}.`;
        if (place === SETTING && OWNERS.has(key) && 'id' in value) {
          owner = `${OWNERS.get(key)} ${String(value.id)}`;
          inside = '';
        }
        for (const name in value) {
          const child: unknown = value[name as keyof typeof value];
          if (typeof child === 'string' || typeof child === 'object') visit(child, name, placeOf(name, place, value), owner, inside);
        }
      }
    };
    visit(root, '', SETTING, 'The project', '');
  };
}

/** Every text of a document that could open a file or an address: as a whole, or somewhere inside when it is code. */
export function textsThatOpen(doc: object): Array<{ readonly text: string; readonly isCode: boolean }> {
  const texts: Array<{ text: string; isCode: boolean }> = [];
  sourceFinder()(doc, ({ place, text }) => {
    const isCode = place === CODE || place === SHADER;
    texts.push({ text, isCode });
    const plain = unescaped(text);
    if (plain !== text) texts.push({ text: plain, isCode });
  });
  return texts;
}

/** Refuse an edit that would make the renderer read a file, fetch a URL or run code
 *  the project did not already have. Imports set newMedia: their files are approved. */
export function assertAllowedSources(
  before: ProjectDoc,
  after: ProjectDoc,
  { newMedia, catalogs }: { readonly newMedia: boolean; readonly catalogs: OfflineEditorCatalogs },
): void {
  const findSources = sourceFinder();
  const known = new Map<string, Set<string>>();
  const keyOf = ({ place, field }: Finding) => (place.byField ? `${place.name}/${field}` : place.name);
  const allow = (finding: Finding) => {
    const key = keyOf(finding);
    const texts = known.get(key);
    if (texts) texts.add(finding.text);
    else known.set(key, new Set([finding.text]));
  };
  findSources(before, allow);
  findSources([
    ...catalogs.templates.map(({ code, props }) => ({ kind: 'motion-graphic', code, props })),
    ...catalogs.audio.map(({ src }) => ({ src })),
    ...SOUND_EFFECTS.map(({ id }) => ({ src: soundEffectSrc(id) })),
  ], allow);
  if (newMedia) {
    const present = new Set(before.assets.map(({ id }) => id));
    findSources(after.assets
      .filter(({ id, src }) => !present.has(id) && uploadNameOfSource(src))
      .map(({ src, originalFilePath }) => ({ src, originalFilePath })), allow);
  }
  findSources(after, (finding) => {
    if (known.get(keyOf(finding))?.has(finding.text)) return;
    if (finding.place.name.startsWith('graphic') && known.get(MEDIA.name)?.has(finding.text)) return;
    throw new ApiError(
      'edit_rejected',
      `${finding.owner}: ${finding.field} would bring in a file, link, code or style the project does not use yet. `
        + 'Use media that is already in the project, or import it first.',
    );
  });
}
