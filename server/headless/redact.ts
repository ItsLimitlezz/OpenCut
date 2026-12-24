// Takes out of a text what must not leave the service: credentials, wherever they stand and
// however they were escaped on the way, and the folders of the server.
import { tmpdir } from 'node:os';
import { scrubInternalPaths } from '../error-scrub.ts';
import { getKey, KEY_NAMES, NON_SECRET_NAMES } from '../keystore.ts';
import { uploadDir } from '../media-dir.ts';
import { runtimeProfile } from '../runtime-profile.ts';

const REDACTED = '[redacted]';
/** Shorter ones are placeholders, and removing every "0" would leave nothing to read. */
const MIN_SECRET_LENGTH = 4;
const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIALS?)$/i;

/**
 * Credentials that can be recognised without knowing them, such as a key that a client sent or one
 * that a provider signed. The group is what goes, or everything if there is none.
 * None may read on to the end of the text from every place where it could begin: clients choose
 * some of what is logged, and the service stands still while it searches.
 */
const RECOGNISABLE: readonly RegExp[] = [
  /\bocc1\.[^\s"'`,;)\]}]+/gid,
  /\b(?:bearer|basic)\s+([^\s"'`,;)\]}]+)/gid,
  // A field of a header, a query or an object, also as JSON inside of JSON.
  // In lists of headers and in a Map, a comma or an arrow follows the quoted name.
  /(?:token|secret|password|passwd|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|credentials?|signature|authorization|cookie)(?:(?:\\*["'])?\s{0,3}[:=]>?|\\*["'],)\s{0,3}(?:(?:bearer|basic|key|token)\s+)?(\\*"[^"]*|\\*'[^']*|[^\s"'`,;&)\]}]+)/gid,
  /\bcookie:\s{0,3}([^\n"']+)/gid,
  // What a signed URL is signed with.
  /\b(?:https?|wss?):\/\/[^\s"'`<>?#]+((?:[?#][^\s"'`<>]+)?)/gid,
  // The query without its host, as in the `path` of a request and the `search` of a URL object.
  /\?([\w.~%[\]-]+=[^\s"'`<>]*)/gd,
  /\bURLSearchParams \{([^}]*)/gd,
  /:\/\/([^\s"'`<>/]+)@/gd,
  /(?<![\w-])(?=[\w-]*\beyJ)[\w-]+\.[\w-]+\.[\w-]*/gd, // A JSON Web Token.
  // 32 random bytes in base64url, the form of every token that OpenChatCut makes.
  /(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{43}(?![\w-])/gd,
  // Bytes printed as numbers can spell anything.
  /<(?:Buffer )?[\da-f]{2}\b[^<>]*>?/gd,
  /\bUint8Array\(\d+\) (\[[^[\]]*\]?)/gd,
];

/** Also finds the character escaped in JSON or by util.inspect, or encoded in a URL, more than once if need be. */
function anySpelling(character: string): string {
  if (/[a-z\d]/i.test(character)) return character;
  const units = Array.from({ length: character.length }, (_, index) => character.charCodeAt(index).toString(16).padStart(4, '0'));
  const bytes = [...Buffer.from(character)].map((byte) => `%(?:25)*${byte.toString(16).padStart(2, '0')}`);
  const spellings = [
    `\\\\{0,64}${units.map((unit) => `\\u${unit}`).join('')}`,
    units.map((unit) => `\\\\{1,64}u${unit}`).join(''),
    bytes.join(''),
    ...(character === ' ' ? ['\\+'] : []),
  ];
  return `(?:${spellings.join('|')})`;
}

function patternOf(secret: string): RegExp {
  const bytes = Buffer.from(secret);
  const spellings = [secret, bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url')];
  return new RegExp(spellings.map((text) => [...text].map(anySpelling).join('')).join('|'), 'gid');
}

/** Of a proxy or a provider, which may stand in an address instead of in a key. */
function passwordsIn(address: string): string[] {
  const password = /\/\/[^\s/:]*:([^\s/]+)@/.exec(address)?.[1];
  if (password === undefined) return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

function currentSecrets(): string[] {
  const environment = Object.entries(process.env).map(([name, value = '']) => [name, value] as const);
  const settings = KEY_NAMES.map((name) => [name, getKey(name)] as const);
  return [
    ...environment.filter(([name]) => SECRET_ENV_NAME.test(name)),
    ...settings.filter(([name]) => !NON_SECRET_NAMES.has(name)),
  ].map(([, value]) => value)
    .concat([...environment, ...settings].flatMap(([, value]) => passwordsIn(value)))
    // One with several lines, such as a private key, can arrive line by line.
    .flatMap((value) => value.split(/[\r\n]+/))
    .map((value) => value.trim())
    .filter((value) => value.length >= MIN_SECRET_LENGTH);
}

/** Grows only: a worker can still use a key that has just been replaced in the settings. */
const known = new Map<string, RegExp>();

function knownSecrets(): RegExp[] {
  for (const secret of currentSecrets()) if (!known.has(secret)) known.set(secret, patternOf(secret));
  return [...known.values()];
}

/** Only the secrets of this service. Leaves a placeholder alone, as in "password=%s". */
export const redactKnownSecrets = (text: string): string => cut(text, knownSecrets());

export const redactSecrets = (text: string): string => cut(text, [...RECOGNISABLE, ...knownSecrets()]);

function cut(text: string, patterns: readonly RegExp[]): string {
  // All are looked for in the original: removing a part of one could make the rest unrecognisable.
  const spans = patterns
    .flatMap((pattern) => [...text.matchAll(pattern)].map(({ indices }) => indices![1] ?? indices![0]!))
    .sort(([left], [right]) => left - right);
  let clean = '';
  let position = 0;
  for (const [start, end] of spans) {
    if (end <= position || start === end) continue;
    if (start >= position) clean += `${text.slice(position, start)}${REDACTED}`;
    position = end;
  }
  return clean + text.slice(position);
}

/** The scrubber alone misses folders with unusual names. */
export function hideHostPaths(text: string): string {
  const folders = [uploadDir(), runtimeProfile().rootDir, tmpdir()];
  return scrubInternalPaths(folders.reduce((rest, folder) => rest.replaceAll(folder, '…'), text.replaceAll('file://', '')));
}
