// What a save of the web editor brings into a project. Only new parts are checked: what the project already
// has was allowed before, and a large document would take long.
import { uploadNameOfSource } from '../media-dir.ts';
import { resolveProductAsset } from '../product-assets.ts';
import { ApiError } from './contract.ts';

type Fields = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is object => value !== null && typeof value === 'object';
const idOf = (value: unknown): unknown => (isObject(value) ? (value as Fields).id : undefined);

/**
 * The parts of `after` that differ from `before`, at their places, or undefined. Entries of a list are the same
 * if they have the same id. The plain fields beside a change stay, because they say what it is, for example `kind`.
 */
export function newParts(before: unknown, after: unknown): unknown {
  if (before === after) return undefined;
  if (!isObject(before) || !isObject(after) || Array.isArray(before) !== Array.isArray(after)) return after;
  if (Array.isArray(after)) {
    const old = before as readonly unknown[];
    const byId = new Map(old.map((entry) => [idOf(entry), entry]));
    const parts = after
      .map((entry, index) => newParts(idOf(entry) === undefined ? old[index] : byId.get(idOf(entry)), entry))
      .filter((part) => part !== undefined);
    return parts.length ? parts : undefined;
  }
  const parts: Record<string, unknown> = {};
  let differs = false;
  for (const [key, value] of Object.entries(after)) {
    const part = newParts((before as Fields)[key], value);
    if (part !== undefined) differs = true;
    if (part !== undefined || !isObject(value)) parts[key] = part ?? value;
  }
  return differs ? parts : undefined;
}

function visit(value: unknown, see: (fields: Record<string, unknown>) => void): void {
  if (!isObject(value)) return;
  if (!Array.isArray(value)) see(value as Record<string, unknown>);
  for (const child of Object.values(value)) visit(child, see);
}

/**
 * Takes out where a file lies on this machine, unless the project already says so. Such a path only goes into
 * files for other editors, so losing it is better than refusing a project that an undo brought it back to.
 */
export function dropNewHostPaths(before: unknown, after: unknown): void {
  const known = new Set<unknown>();
  visit(before, ({ originalFilePath }) => { known.add(originalFilePath); });
  visit(after, (fields) => {
    if (fields.originalFilePath !== undefined && !known.has(fields.originalFilePath)) delete fields.originalFilePath;
  });
}

const MEDIA_FIELD = /(?:src|url|path)$|(?:^|_)(?:cube|lut)$/i;
const HOST_FILE = /^\s*(?:file:|[a-z]:[\\/]|[\\/])/i;

/** The exporter refuses these as well. Here the person still knows which clip it was. */
export function assertNoHostFiles(part: unknown): void {
  visit(part, (fields) => {
    for (const [key, text] of Object.entries(fields)) {
      if (typeof text !== 'string' || key === 'originalFilePath' || !MEDIA_FIELD.test(key) || !HOST_FILE.test(text)) continue;
      if (uploadNameOfSource(text) || resolveProductAsset(text)) continue;
      const { name, id } = fields;
      throw new ApiError(
        'edit_rejected',
        `${String(name ?? id ?? 'Something in the project')} uses a file on the server that is not in the media library. Upload the file and use that instead.`,
        { field: key },
      );
    }
  });
}
